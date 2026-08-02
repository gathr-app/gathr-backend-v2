import {AuthData} from "firebase-functions/tasks";
import * as admin from "firebase-admin";
import {BaseMessage} from "firebase-admin/lib/messaging/messaging-api";
import {PROJECT_ID, PROJECT_LOCATION, TIMEZONE_MAPPINGS} from "./constants";
import {PubSub} from "@google-cloud/pubsub";
import {CloudTasksClient} from "@google-cloud/tasks";

export const pubsub = new PubSub();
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

const submitPushNotifWithRetryJob = async (message: admin.messaging.MulticastMessage) => {
  await pubsub.topic("push-notif-queue").publishMessage({json: message});
};

export const sendPushMessageWithRetry = async (
  message: admin.messaging.MulticastMessage,
  attempt = 0
): Promise<void> => {
  const MAX_RETRIES = 5;
  const BACKOFF_DELAYS = [500, 1000, 2000, 4000, 8000];
  const remainingTokens = [...message.tokens];
  const permanentFailures: string[] = [];
  try {
    const response = await admin.messaging().sendEachForMulticast({
      ...message,
      tokens: remainingTokens,
    });
    const retriableTokens: string[] = [];
    response.responses.forEach((result, index) => {
      const token = remainingTokens[index];
      if (result.error) {
        if ([
          "messaging/internal-error",
          "messaging/server-unavailable",
          "messaging/quota-exceeded",
          "messaging/unavailable",
        ].includes(result.error.code)) {
          retriableTokens.push(token);
        } else {
          permanentFailures.push(token);
          console.warn(`Permanent failure for token ${token}: ${result.error.code} - ${result.error.message}`);
        }
      }
    });
    if (retriableTokens.length === 0) {
      return;
    }
    if (attempt < MAX_RETRIES) {
      const delay = BACKOFF_DELAYS[attempt];
      console.warn(
        `${retriableTokens.length} messages failed with retriable errors. ` +
        `Retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})`
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
      await sendPushMessageWithRetry({
        ...message,
        tokens: retriableTokens,
      }, attempt + 1);
    } else {
      console.error(`Max retries (${MAX_RETRIES}) exceeded. ${retriableTokens.length} messages failed permanently.`);
    }
  } catch (error) {
    console.error(`Messaging API error on attempt ${attempt + 1}:`, error);
    if (attempt < MAX_RETRIES) {
      const delay = BACKOFF_DELAYS[attempt];
      console.warn(`API error, retrying all ${remainingTokens.length} tokens in ${delay}ms`);
      await new Promise((resolve) => setTimeout(resolve, delay));
      return sendPushMessageWithRetry(message, attempt + 1);
    }
  }
};

export const sendPushNotifToUid = async (uid: string, message: BaseMessage): Promise<boolean> => {
  try {
    const snapshot = await firestore.collection("fcmTokens").where("user", "==", uid).get();
    const tokens = snapshot.docs.map((doc) => doc.data().tok as string);
    if (tokens.length === 0) return false;
    await submitPushNotifWithRetryJob({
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
      if (tokens.length === 0) return;
      await submitPushNotifWithRetryJob({
        ...message,
        tokens: tokens.slice(0, 500), // 500 token limit, likely never enforced since 30 people ~= 30 devices
      });
    });
    await Promise.all(promises);
    return true;
  } catch (error) {
    console.error(error);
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

export const cloudTasksClient = new CloudTasksClient();
export const getCloudTaskPath = (client: CloudTasksClient, queueName: string, taskName: string) => {
  const parentPath = client.queuePath(PROJECT_ID, PROJECT_LOCATION, queueName);
  const taskPath = client.taskPath(PROJECT_ID, PROJECT_LOCATION, queueName, taskName);
  return {parentPath, taskPath};
};
