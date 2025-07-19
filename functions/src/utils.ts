import {AuthData} from "firebase-functions/tasks";
import * as admin from "firebase-admin";
import {BaseMessage} from "firebase-admin/lib/messaging/messaging-api";
import {TIMEZONE_MAPPINGS} from "./constants";

export const firestore = admin.firestore();
export const messaging = admin.messaging();
export const auth = admin.auth();
export const storage = admin.storage();

export const assertAllKeys:
  (obj: object | null | undefined, keys: string[]) => void = (obj, keys) => {
    if (obj === null || obj === undefined) {
      throw new Error("Object is null or undefined");
    }
    for (const key of keys) {
      if (!(key in obj)) {
        throw new Error(`Missing required key: ${key}`);
      }
    }
  };

export const assertLoggedIn:
  (auth: AuthData | undefined) => AuthData = (auth) => {
    if (!auth) {
      throw new Error("You have to be signed in to view this resource");
    }
    return auth;
  };

export const secondsSince1970: () => number = () => (
  Math.floor(Date.now() / 1000)
);

export const validateArg = (
  arg: unknown,
  key: string,
  validator: (arg: unknown) => boolean
): void => {
  if (!validator(arg)) {
    throw new Error(`Validation failed for input ${key}: ${arg}`);
  }
};

export const getOrgDetailsFromAuth = async (authObj: AuthData): Promise<{
  orgId: string,
}> => {
  const user = await auth.getUser(authObj.uid);
  const orgId: string | undefined = user.customClaims?.o;
  if (!orgId) {
    throw new Error("Organization ID not found in user claims");
  }
  return {orgId};
};

export const getOrgDetailsFromAuthWithInsta = async (authObj: AuthData): Promise<{
  orgId: string,
  igUserId: string | null,
  igUsername: string | null,
  igName: string | null,
}> => {
  const user = await auth.getUser(authObj.uid);
  const tok: string | undefined = user.customClaims?.ig;
  const orgId: string | undefined = user.customClaims?.o;
  let igUserId: string | null = null;
  let igUsername: string | null = null;
  let igName: string | null = null;
  if (!orgId) {
    throw new Error("Organization ID not found in user claims");
  }
  if (tok) {
    const igUrl = `https://graph.instagram.com/v22.0/me?fields=user_id,username,name&access_token=${tok}`;
    const response = await fetch(igUrl, {method: "GET"});
    const respJson = await response.json();
    if (respJson.user_id === undefined) {
      throw new Error("Could not find user ID associated with token");
    }
    if (respJson.username === undefined) {
      throw new Error("Could not find username associated with token");
    }
    if (respJson.name === undefined) {
      throw new Error("Could not find name associated with token");
    }
    igUserId = respJson.user_id;
    igUsername = respJson.username;
    igName = respJson.name;
  }
  return {orgId, igUserId, igUsername, igName};
};

export const getUniversityDomain = (authObj: AuthData): string => {
  const email = authObj.token.email;
  if (!email) {
    throw new Error("Email not found");
  }
  return email.split("@")[1];
};

export const getUserTimeZone = (authObj: AuthData): string => {
  const domain = getUniversityDomain(authObj);
  const tz = TIMEZONE_MAPPINGS[domain];
  if (tz === undefined) {
    throw new Error("Could not find timezone");
  }
  return tz;
};

export const sendPushNotifToUid = async (uid: string, message: BaseMessage): Promise<boolean> => {
  try {
    const snapshot = await firestore.collection("fcmTokens").where("user", "==", uid).get();
    const tokens = snapshot.docs.map((doc) => doc.data().tok as string);
    await messaging.sendEachForMulticast({
      ...message,
      tokens,
    });
    return true;
  } catch {
    return false;
  }
};

export const sendPushNotifToMemberList = async (memberList: string[], message: BaseMessage): Promise<boolean> => {
  try {
    const chunkSize = 30;
    const memberListChunks = Array.from({length: Math.ceil(memberList.length / chunkSize)}, (_, i) =>
      memberList.slice(i * chunkSize, i * chunkSize + chunkSize)
    );
    const promises = memberListChunks.map(async (memberListChunk) => {
      const uids_ = await Promise.all(
        memberListChunk.map((email) => auth.getUserByEmail(email).then((user) => user.uid).catch(() => null))
      );
      const uids = uids_.filter((uid) => uid !== null);
      if (uids.length === 0) return;
      const snapshot = await firestore.collection("fcmTokens").where("user", "in", uids).get();
      const tokens = snapshot.docs.map((doc) => doc.data().tok as string);
      console.log(tokens);
      await messaging.sendEachForMulticast({
        ...message,
        tokens: tokens.slice(0, 500), // 500 token limit, likely never enforced since 30 people ~= 30 devices
      });
    });
    await Promise.all(promises);
    return true;
  } catch (error) {
    console.warn(error);
    return false;
  }
};

export const checkIsLicensed = async (authObj: AuthData) => {
  const doc = await firestore.collection("metadata").doc("licenseMappings").get();
  const licensed: string[] | undefined = doc.data()?.licensed;
  const nonLicensed: string[] | undefined = doc.data()?.nonLicensed;
  if (licensed === undefined || nonLicensed === undefined) {
    throw new Error("University license mapping does not exist");
  }
  const domain = getUniversityDomain(authObj);
  if (licensed.includes(domain)) {
    return true;
  } else if (nonLicensed.includes(domain)) {
    return false;
  } else {
    throw new Error("Domain is not authorized");
  }
};
