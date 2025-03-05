import {
  assertAllKeys,
  assertLoggedIn,
  secondsSince1970,
  auth,
  firestore,
  storage,
  getUniversityDomain,
  sendPushNotifToUid} from "./utils";
import {Auth, ListUsersResult} from "firebase-admin/auth";
import {onSchedule} from "firebase-functions/scheduler";
import {UserRecord} from "firebase-functions/v1/auth";
import {onCall, HttpsError, onRequest} from "firebase-functions/https";
import {instagram, INSTAGRAM_APP_SECRET, INSTAGRAM_WEBHOOK_VERIFY_TOKEN} from "./constants";
import {AuthData} from "firebase-functions/tasks";
import {FieldValue} from "firebase-admin/firestore";

/*
Custom Claims reference:
ig: string - Long lived instagram access token
ie: number - Number of seconds after the Unix epoch before it expires
il: number - Number of seconds after the Unix epoch before the last post was made
in: boolean - Whether push notifications for new IG post NOT allowed (can be undefined)
*/

const setIgProfileMappingsFromTokenAndJoinSelf = async (tok: string, universityDomain: string, authObj: AuthData) => {
  if (authObj.token.email === undefined) throw new Error("Undefined email");
  const profileUrl = `https://graph.instagram.com/v22.0/me?fields=user_id,username,name,profile_picture_url,biography&access_token=${tok}`;
  const resp = await fetch(profileUrl, {method: "GET"});
  const respJson = await resp.json();
  if (respJson.user_id) {
    const imageResp = await fetch(respJson.profile_picture_url ?? "https://api.dicebear.com/9.x/identicon/png?seed=George");
    const imageBuffer = Buffer.from(await imageResp.arrayBuffer());
    const storagePath = `profilePics/${respJson.user_id}`;
    const bucket = storage.bucket();
    const file = bucket.file(storagePath);
    const joinOwnOrg = async () => {
      const memberMappingCollection = firestore.collection("memberMappings");
      const memberSnapshot = await memberMappingCollection
        .where("by", "==", authObj.token.email)
        .where("on", "==", respJson.user_id)
        .get();
      if (!memberSnapshot.empty) {
        return;
      }
      const batch = firestore.batch();
      batch.create(
        memberMappingCollection.doc(),
        {
          by: authObj.token.email,
          on: respJson.user_id,
          at: FieldValue.serverTimestamp(),
        },
      );
      batch.update(
        firestore.collection("users").doc(authObj.token.uid),
        {joinedCount: FieldValue.increment(1)},
      );
      batch.update(
        firestore.collection("igProfileMappings").doc(respJson.user_id),
        {memberCount: FieldValue.increment(1)},
      );
      batch.update(
        firestore.collection("memberLists").doc(respJson.user_id),
        {memberList: FieldValue.arrayUnion(authObj.token.email)},
      );
      await batch.commit();
    };
    try {
      await firestore.collection("igProfileMappings").doc(respJson.user_id).create({
        memberCount: 0,
        majors: [],
        tags: [],
      });
      // eslint-disable-next-line no-empty
    } catch {}
    await Promise.all([
      firestore.collection("igProfileMappings").doc(respJson.user_id).set({
        username: respJson.username,
        name: respJson.name ?? null,
        bio: respJson.biography ?? null,
        universityDomain: universityDomain,
        mostRecentAdmin: authObj.token.email, // memberCount, majors, tags need to be defaulted client-side
      }, {merge: true}),
      firestore.collection("memberLists").doc(respJson.user_id).create({
        memberList: [],
      }).catch(() => Promise.resolve()),
      firestore.collection("allOrgs").doc(getUniversityDomain(authObj)).set(
        {[respJson.user_id]: {
          username: respJson.username,
          bio: respJson.biography ?? null,
          name: respJson.name ?? null,
        }},
        {merge: true}
      ),
      firestore.collection("allOrgsUpdates").doc(getUniversityDomain(authObj)).set({
        update: new Date().getTime(),
      }),
      file.save(imageBuffer),
      joinOwnOrg(),
    ]);
  }
};

export const instagramExchangeToken = onCall({secrets: [INSTAGRAM_APP_SECRET]}, async (req) => {
  const authObj = assertLoggedIn(req.auth);
  assertAllKeys(req.data, ["code"]);
  if (process.env.INSTAGRAM_APP_SECRET === undefined) {
    throw new HttpsError(
      "internal",
      "Undefined Instagram App Secret"
    );
  }

  const tokenUrl = "https://api.instagram.com/oauth/access_token";

  const formData = new FormData();
  formData.append("client_id", instagram.INSTAGRAM_CLIENT_ID);
  formData.append("client_secret", process.env.INSTAGRAM_APP_SECRET);
  formData.append("grant_type", "authorization_code");
  formData.append("redirect_uri", instagram.INSTAGRAM_REDIRECT_URI);
  formData.append("code", String(req.data.code));
  const response = await fetch(tokenUrl, {
    method: "POST",
    body: formData,
  });
  const authData = await response.json();

  if (!authData.access_token) {
    return authData;
  }

  const longLivedTokenUrl = "https://graph.instagram.com/access_token" +
    "?grant_type=ig_exchange_token" +
    `&client_secret=${process.env.INSTAGRAM_APP_SECRET}` +
    `&access_token=${authData.access_token}`;

  const longLivedResponse = await fetch(longLivedTokenUrl, {
    method: "GET",
  });
  const longLivedData = await longLivedResponse.json();
  const tok = longLivedData?.access_token;
  const expiresIn = longLivedData?.expires_in;
  let isFirstTime = true;
  if (tok && expiresIn) {
    const currentUser = await auth.getUser(authObj.uid);
    const currentClaims = currentUser.customClaims ?? {};
    if (Object.keys(currentClaims).length > 0) {
      isFirstTime = false;
    }
    await Promise.all([
      auth.setCustomUserClaims(authObj.uid, {
        ...currentClaims,
        ig: tok,
        ie: secondsSince1970() + expiresIn,
      }),
      setIgProfileMappingsFromTokenAndJoinSelf(tok, getUniversityDomain(authObj), authObj),
    ]);
  }
  return {
    isFirstTime,
    ...longLivedData,
  };
});

const tokenRefreshHelper = async (auth: Auth, user: UserRecord) => {
  const currentClaims = user.customClaims ?? {};
  if (typeof currentClaims.ig !== "string") {
    return;
  }
  if (currentClaims.ie - secondsSince1970() > 1296000) {
    return;
  } // 15 * 24 * 60 * 60

  const refreshUrl = "https://graph.instagram.com/refresh_access_token" +
    "?grant_type=ig_refresh_token" +
    `&access_token=${currentClaims.ig}`;
  const resp = await fetch(refreshUrl, {method: "GET"});
  const respJson = await resp.json();

  const tok = respJson?.access_token;
  const expiresIn = respJson?.expires_in;
  if (tok && expiresIn) {
    await auth.setCustomUserClaims(user.uid, {
      ...currentClaims,
      ig: tok,
      ie: secondsSince1970() + expiresIn,
    });
  } else {
    console.warn(`Token refresh failed for uid ${user.uid}
      with response ${JSON.stringify(respJson)}`);
  }
};

const postRemindHelper = async (auth: Auth, user: UserRecord) => {
  const currentClaims = user.customClaims ?? {};
  if (typeof currentClaims.ig !== "string" || currentClaims.in) {
    return;
  }
  const mediaUrl = `https://graph.instagram.com/v22.0/me/media?limit=1&fields=id,timestamp&access_token=${currentClaims.ig}`;
  const resp = await fetch(mediaUrl, {method: "GET"});
  const respJson = await resp.json();
  const postId: string | null = respJson?.data?.[0]?.id ?? null;
  const postTimestamp: string | null = respJson?.data?.[0]?.timestamp ?? null;
  if (postId && postTimestamp) {
    const postTime = Math.floor(new Date(postTimestamp).getTime() / 1000);
    if (typeof currentClaims.il === "number" && postTime > currentClaims.il) {
      const snapshot = await firestore.collection("posts").where("igMediaId", "==", postId).get();
      if (!snapshot.empty) return;
      const wittyTitles = [
        "A new event, perhaps?",
        "New post detected!",
      ];
      sendPushNotifToUid(user.uid, {
        notification: {
          title: wittyTitles[Math.floor(Math.random() * wittyTitles.length)],
          body: "We noticed you posted to Instagram. Click here to create an event from it!",
        },
        data: {
          mode: "create",
          postId: postId,
        },
        apns: {
          payload: {
            aps: {
              sound: "default",
            },
          },
        },
      });
    }
    await auth.setCustomUserClaims(user.uid, {
      ...currentClaims,
      il: postTime,
    });
  }
};

const applyToAllUsers = async (userFunc: (auth: Auth, user: UserRecord) => Promise<void>) => {
  const batchSize = 100;
  let keepListingUsers = true;
  let nextPageToken: string | undefined = undefined;
  while (keepListingUsers) {
    const userListResult: ListUsersResult = await auth.listUsers(batchSize, nextPageToken);
    const promises: Promise<void>[] = [];
    userListResult.users.forEach((user: UserRecord) => {
      promises.push(userFunc(auth, user));
    });
    await Promise.allSettled(promises);
    nextPageToken = userListResult.pageToken;
    if (nextPageToken === undefined) {
      keepListingUsers = false;
    }
  }
};

export const refreshInstagram = onSchedule("0 0 * * *", async () => {
  await applyToAllUsers(tokenRefreshHelper);
});

export const remindOrgIfNewPost = onSchedule("0 * * * *", async () => {
  await applyToAllUsers(postRemindHelper);
});

export const unlinkInstagram = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const user = await auth.getUser(authObj.uid);
  const currentClaims = user.customClaims;
  if (currentClaims === undefined) {
    return;
  }
  const newClaims = {...currentClaims};
  delete newClaims.ig;
  delete newClaims.ie;
  await auth.setCustomUserClaims(authObj.uid, newClaims);
});

export const igWebhook = onRequest(
  {cors: true, secrets: [INSTAGRAM_WEBHOOK_VERIFY_TOKEN]},
  async (req, res) => {
    if (req.method === "GET" && req.query["hub.mode"] === "subscribe") {
      if (process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN !== req.query["hub.verify_token"]) {
        res.status(403).send();
        return;
      }
      res.status(200).send(req.query["hub.challenge"]);
      return;
    }

    res.status(200).send();
  }
);

