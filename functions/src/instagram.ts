import {
  assertAllKeys,
  assertLoggedIn,
  secondsSince1970,
  auth,
  firestore,
  storage,
  getUniversityDomain,
  sendPushNotifToUid,
  checkIsLicensed} from "./utils";
import {Auth, ListUsersResult} from "firebase-admin/auth";
import {onSchedule} from "firebase-functions/scheduler";
import {UserRecord} from "firebase-functions/v1/auth";
import {onCall} from "firebase-functions/https";
import {appConstants, INSTAGRAM_APP_SECRET} from "./constants";
import {AuthData} from "firebase-functions/tasks";
import {FieldValue} from "firebase-admin/firestore";

/*
Custom Claims reference:
ig: string - Long lived instagram access token
ie: number - Number of seconds after the Unix epoch before it expires
il: number - Number of seconds after the Unix epoch before the last post was made
in: boolean - Whether push notifications for new IG post NOT allowed (can be undefined)
*/

const setProfileMappingsFromTokenAndJoinSelf = async (authObj: AuthData, currentClaims: Record<string, any>) => {
  if (authObj.token.email === undefined) throw new Error("Undefined email");
  const universityDomain = getUniversityDomain(authObj);
  const profileUrl = `https://graph.instagram.com/v22.0/me?fields=user_id,username,name,profile_picture_url,biography&access_token=${currentClaims.ig}`;
  const resp = await fetch(profileUrl, {method: "GET"});
  const respJson = await resp.json();
  if (!respJson.user_id || !respJson.username) {
    throw new Error(`Invalid Instagram profile response: ${JSON.stringify(respJson)}`);
  }
  let orgDocRef: FirebaseFirestore.DocumentReference<FirebaseFirestore.DocumentData, FirebaseFirestore.DocumentData>;
  let addOrgClaimPromise;
  let createNonLicensedIgProfileMappingsPromise;
  let nonLicensedTokenStorePromise: Promise<unknown> = Promise.resolve();
  const currOrgId: string | undefined = currentClaims.o;
  let existingOrgData: Record<string, any> = {};
  const isLicensed = await checkIsLicensed(authObj);
  if (currOrgId && isLicensed) {
    orgDocRef = firestore.collection("profileMappings").doc(currOrgId);
    createNonLicensedIgProfileMappingsPromise = Promise.resolve();
    existingOrgData = (await orgDocRef.get()).data() ?? {};
    addOrgClaimPromise = auth.setCustomUserClaims(authObj.uid, currentClaims);
  } else {
    if (isLicensed) {
      throw new Error("This domain is not authorized to provision new accounts or use non-licensed account linkage.");
    }
    const mappingCheckSnapshot = await firestore.collection("nonLicensedIgProfileMappings").where("igUserId", "==", respJson.user_id).get();
    if (mappingCheckSnapshot.docs.length === 1) {
      const nonLicensedOrgData = mappingCheckSnapshot.docs[0].data();
      const orgId: string | undefined = nonLicensedOrgData.orgId;
      const universityDomainCheck: string | undefined = nonLicensedOrgData.universityDomain;
      if (!orgId || !universityDomainCheck) {
        throw new Error("Could not find orgId and universityDomain in mapping");
      }
      if (universityDomainCheck !== universityDomain) {
        throw new Error("This org is associated with another domain");
      }
      orgDocRef = firestore.collection("profileMappings").doc(orgId);
      createNonLicensedIgProfileMappingsPromise = Promise.resolve();
    } else if (mappingCheckSnapshot.docs.length === 0) {
      orgDocRef = firestore.collection("profileMappings").doc();
      createNonLicensedIgProfileMappingsPromise = firestore.collection("nonLicensedIgProfileMappings").add({
        orgId: orgDocRef.id,
        igUserId: respJson.user_id,
        universityDomain: universityDomain,
      });
    } else {
      throw new Error(`Invalid count ${mappingCheckSnapshot.docs.length} received for nonLicensedIgProfileMappings check`);
    }
    addOrgClaimPromise = auth.setCustomUserClaims(authObj.uid, {
      ...currentClaims,
      o: orgDocRef.id,
    });
    nonLicensedTokenStorePromise = (async () => {
      const collection = firestore.collection("nonLicensedTokenStore");
      const snapshot = await collection.where("email", "==", authObj.token.email).get();
      const hasTokenItem = snapshot.docs.some((doc) => doc.data().orgId == orgDocRef.id);
      if (!hasTokenItem) {
        await collection.add({
          email: authObj.token.email,
          tok: currentClaims.ig,
          expiresAt: currentClaims.ie,
          orgId: orgDocRef.id,
        });
      }
    })();
  }
  const uploadProfilePic = async (respJson: any) => {
    const storagePath = `profilePics/${orgDocRef.id}`;
    const bucket = storage.bucket();
    const file = bucket.file(storagePath);
    const [exists] = await file.exists();
    if (!exists) {
      const imageResp = await fetch(respJson.profile_picture_url ?? "https://api.dicebear.com/9.x/identicon/png?seed=George");
      const imageBuffer = Buffer.from(await imageResp.arrayBuffer());
      await file.save(imageBuffer);
    }
  };
  const joinOwnOrg = async () => {
    const memberMappingCollection = firestore.collection("memberMappings");
    const memberSnapshot = await memberMappingCollection
      .where("by", "==", authObj.token.email)
      .where("on", "==", orgDocRef.id)
      .get();
    if (!memberSnapshot.empty) {
      return;
    }
    const batch = firestore.batch();
    batch.create(
      memberMappingCollection.doc(),
      {
        by: authObj.token.email,
        on: orgDocRef.id,
        at: FieldValue.serverTimestamp(),
      },
    );
    batch.update(
      orgDocRef,
      {memberCount: FieldValue.increment(1)},
    );
    batch.update(
      firestore.collection("memberLists").doc(orgDocRef.id),
      {memberList: FieldValue.arrayUnion(authObj.token.email)},
    );
    await batch.commit();
  };
  try {
    await orgDocRef.create({
      memberCount: 0,
      majors: [],
      tags: [],
    });
    // eslint-disable-next-line no-empty
  } catch {}
  const newShortName = existingOrgData.shortName ?? respJson.username ?? "Org";
  const newFullName = existingOrgData.fullName ?? respJson.name ?? "Organization";
  const newBio = existingOrgData.bio ?? respJson.biography ?? null;
  await Promise.all([
    orgDocRef.set({
      igUserId: respJson.user_id,
      shortName: newShortName,
      fullName: newFullName,
      bio: newBio,
      universityDomain: universityDomain,
      mostRecentAdmin: authObj.token.email,
    }, {merge: true}),
    firestore.collection("memberLists").doc(orgDocRef.id).create({
      memberList: [],
    }).catch(() => Promise.resolve()),
    firestore.collection("allOrgs").doc(getUniversityDomain(authObj)).set(
      {[orgDocRef.id]: {
        shortName: newShortName,
        bio: newBio,
        fullName: newFullName,
        igUserId: respJson.user_id,
      }},
      {merge: true}
    ),
    firestore.collection("allOrgsUpdates").doc(getUniversityDomain(authObj)).set({
      update: Date.now(),
    }),
    uploadProfilePic(respJson),
    joinOwnOrg(),
    addOrgClaimPromise,
    createNonLicensedIgProfileMappingsPromise,
    nonLicensedTokenStorePromise,
  ]);
};

export const instagramExchangeToken = onCall({secrets: [INSTAGRAM_APP_SECRET]}, async (req) => {
  const authObj = assertLoggedIn(req.auth);
  assertAllKeys(req.data, ["code"]);
  if (process.env.INSTAGRAM_APP_SECRET === undefined) {
    throw new Error("Undefined Instagram App Secret");
  }

  const tokenUrl = "https://api.instagram.com/oauth/access_token";

  const formData = new FormData();
  formData.append("client_id", appConstants.INSTAGRAM_CLIENT_ID);
  formData.append("client_secret", process.env.INSTAGRAM_APP_SECRET);
  formData.append("grant_type", "authorization_code");
  formData.append("redirect_uri", appConstants.INSTAGRAM_REDIRECT_URI);
  formData.append("code", String(req.data.code));
  const response = await fetch(tokenUrl, {
    method: "POST",
    body: formData,
  });
  const authData = await response.json();
  if (!authData.access_token) {
    throw new Error(`Access token missing in response: ${JSON.stringify(authData)}`);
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
  if (!tok || !expiresIn) {
    throw new Error(`Long lived token exchange failed: ${JSON.stringify(longLivedData)}`);
  }
  const currentUser = await auth.getUser(authObj.uid);
  const currentClaims = currentUser.customClaims ?? {};
  const updatedClaims = {
    ...currentClaims,
    ig: tok,
    ie: secondsSince1970() + expiresIn,
  };
  await setProfileMappingsFromTokenAndJoinSelf(authObj, updatedClaims);
  return longLivedData;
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
  if (typeof currentClaims.o !== "string" || typeof currentClaims.ig !== "string" || currentClaims.in) {
    return;
  }
  const mediaUrl = `https://graph.instagram.com/v22.0/me/media?limit=1&fields=id,timestamp&access_token=${currentClaims.ig}`;
  const resp = await fetch(mediaUrl, {method: "GET"});
  const respJson = await resp.json();
  const igMediaId: string | null = respJson?.data?.[0]?.id ?? null;
  const postTimestamp: string | null = respJson?.data?.[0]?.timestamp ?? null;
  if (igMediaId && postTimestamp) {
    const postTime = Math.floor(new Date(postTimestamp).getTime() / 1000);
    if (typeof currentClaims.il === "number" && postTime > currentClaims.il) {
      const snapshot = await firestore.collection("posts").where("mediaId", "==", `instagram_${igMediaId}`).where("orgId", "==", currentClaims.o).get();
      if (!snapshot.empty) return;
      const wittyTitles = [
        "A new event, perhaps?",
        "New post detected!",
      ];
      await sendPushNotifToUid(user.uid, {
        notification: {
          title: wittyTitles[Math.floor(Math.random() * wittyTitles.length)],
          body: "We noticed you posted to Instagram. Click here to create an event from it!",
        },
        data: {
          mode: "create",
          igMediaId: igMediaId,
        },
        apns: {
          payload: {
            aps: {
              sound: "default",
            },
          },
        },
        android: {
          notification: {
            sound: "default",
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
    const promises: Promise<void>[] = userListResult.users.map(async (user: UserRecord) => {
      try {
        await userFunc(auth, user);
      } catch (e) {
        console.error(`Error applying function to user ${user.uid}:`, e);
      }
    });
    await Promise.all(promises);
    nextPageToken = userListResult.pageToken;
    if (nextPageToken === undefined) {
      keepListingUsers = false;
    }
  }
};

export const nonLicensedInactiveIgTokenRefresh = onSchedule("0 0 * * *", async () => {
  const snapshot = await firestore.collection("nonLicensedTokenStore").where("expiresAt", "<", secondsSince1970() + 15 * 24 * 60 * 60).get();
  for (const doc of snapshot.docs) {
    const docData = doc.data();
    const oldTok = docData.tok as string;
    try {
      const refreshUrl = "https://graph.instagram.com/refresh_access_token" +
        "?grant_type=ig_refresh_token" +
        `&access_token=${oldTok}`;
      const resp = await fetch(refreshUrl, {method: "GET"});
      const respJson = await resp.json();
      const newTok = respJson?.access_token;
      const expiresIn = respJson?.expires_in;
      if (newTok === undefined || expiresIn === undefined) {
        throw new Error(`Invalid IG response: ${JSON.stringify(respJson)}`);
      }
      await doc.ref.update({
        tok: newTok,
        expiresAt: secondsSince1970() + expiresIn,
      });
    } catch (e) {
      console.warn(`Failed to refresh token for doc ${doc.id}: ${e instanceof Error ? e.message : e}`);
    }
  }
});

export const refreshInstagram = onSchedule("0 0 * * *", async () => {
  await applyToAllUsers(tokenRefreshHelper);
});

export const remindOrgIfNewPost = onSchedule("0/5 9-19 * * *", async () => {
  await applyToAllUsers(postRemindHelper);
});

export const unlinkOrganization = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const user = await auth.getUser(authObj.uid);
  const isLicensed = await checkIsLicensed(authObj);
  const currentClaims = user.customClaims;
  if (currentClaims === undefined) {
    return;
  }
  const newClaims = {...currentClaims};
  delete newClaims.ig;
  delete newClaims.ie;
  delete newClaims.il;
  if (!isLicensed) {
    const targetOrgId = newClaims.o;
    delete newClaims.o;
    const snapshot = await firestore.collection("nonLicensedTokenStore").where("email", "==", authObj.token.email).get();
    for (const doc of snapshot.docs) {
      const docData = doc.data();
      if (docData.orgId === targetOrgId) {
        await doc.ref.delete();
      }
    }
  }
  await auth.setCustomUserClaims(authObj.uid, newClaims);
});
