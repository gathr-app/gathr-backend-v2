import * as funcsV1 from "firebase-functions/v1";
import {
  assertAllKeys,
  assertLoggedIn,
  constants,
  secondsSince1970,
} from "./utils";
import {Auth, getAuth, ListUsersResult} from "firebase-admin/auth";
import {onSchedule} from "firebase-functions/scheduler";
import {UserRecord} from "firebase-functions/v1/auth";
import {warn} from "firebase-functions/logger";
import {onCall} from "firebase-functions/https";

/*
Custom Claims reference:
ig: string - Long lived instagram access token
ie: number - Number of seconds after the Unix epoch before it expires
*/

export const instagramExchangeToken = funcsV1.runWith({
  secrets: ["INSTAGRAM_APP_SECRET"],
}).https.onCall(async (data, context) => {
  const authObj = assertLoggedIn(context.auth);
  assertAllKeys(data, ["code"]);
  if (process.env.INSTAGRAM_APP_SECRET === undefined) {
    throw new funcsV1.https.HttpsError(
      "internal",
      "Undefined Instagram App Secret"
    );
  }

  const tokenUrl = "https://api.instagram.com/oauth/access_token";

  const formData = new FormData();
  formData.append("client_id", constants.INSTAGRAM_CLIENT_ID);
  formData.append("client_secret", process.env.INSTAGRAM_APP_SECRET);
  formData.append("grant_type", "authorization_code");
  formData.append("redirect_uri", constants.INSTAGRAM_REDIRECT_URI);
  formData.append("code", String(data.code));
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

  funcsV1.logger.warn(longLivedTokenUrl);

  const longLivedResponse = await fetch(longLivedTokenUrl, {
    method: "GET",
  });
  const longLivedData = await longLivedResponse.json();
  const tok = longLivedData?.access_token;
  const expiresIn = longLivedData?.expires_in;
  let isFirstTime = true;
  if (tok && expiresIn) {
    const auth = getAuth();
    const currentUser = await auth.getUser(authObj.uid);
    const currentClaims = currentUser.customClaims ?? {};
    if (Object.keys(currentClaims).length > 0) {
      isFirstTime = false;
    }
    await auth.setCustomUserClaims(authObj.uid, {
      ...currentClaims,
      ig: tok,
      ie: secondsSince1970() + expiresIn,
    });
  }
  return {
    isFirstTime,
    ...longLivedData,
  };
});

const userCronHelper = async (auth: Auth, user: UserRecord) => {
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
    warn(`Token refresh failed for uid ${user.uid}
      with response ${JSON.stringify(respJson)}`);
  }
};

export const refreshInstagram = onSchedule("0 21 * * *", async () => {
  const batchSize = 100;
  const auth = getAuth();
  let keepListingUsers = true;
  let nextPageToken: string | undefined = undefined;
  while (keepListingUsers) {
    const userListResult: ListUsersResult =
      await auth.listUsers(batchSize, nextPageToken);
    const promises: Promise<void>[] = [];
    userListResult.users.forEach((user: UserRecord) => {
      promises.push(userCronHelper(auth, user));
    });
    await Promise.all(promises);
    nextPageToken = userListResult.pageToken;
    if (nextPageToken === undefined) {
      keepListingUsers = false;
    }
  }
});

export const unlinkInstagram = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const auth = getAuth();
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
