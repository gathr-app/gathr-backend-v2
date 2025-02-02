import {AuthData} from "firebase-functions/tasks";
import * as admin from "firebase-admin";
import {HttpsError, FunctionsErrorCode} from "firebase-functions/https";
import * as crypto from "crypto";
import {BaseMessage} from "firebase-admin/lib/messaging/messaging-api";

export const firestore = admin.firestore();
export const messaging = admin.messaging();
export const auth = admin.auth();
export const storage = admin.storage();

const httpsError = (code: FunctionsErrorCode, message: string): HttpsError => {
  return new HttpsError(code, message);
};

export const assertAllKeys:
  (obj: object | null | undefined, keys: string[]) => void = (obj, keys) => {
    if (obj === null || obj === undefined) {
      throw httpsError("invalid-argument", "Object is null or undefined");
    }
    for (const key of keys) {
      if (!(key in obj)) {
        throw httpsError("invalid-argument", `Missing required key: ${key}`);
      }
    }
  };

export const assertLoggedIn:
  (auth: AuthData | undefined) => AuthData = (auth) => {
    if (!auth) {
      throw httpsError(
        "unauthenticated",
        "You have to be signed in to view this resource",
      );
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
    throw httpsError("invalid-argument", `Validation failed for input ${key}: ${arg}`);
  }
};

export const getUserId = async (authObj: AuthData): Promise<string> => {
  const user = await auth.getUser(authObj.uid);
  const tok = user.customClaims?.ig;
  if (!tok) {
    throw httpsError("unauthenticated", "No IG token found");
  }
  const igUrl = `https://graph.instagram.com/v22.0/me?fields=user_id&access_token=${tok}`;
  const response = await fetch(igUrl, {method: "GET"});
  const respJson = await response.json();
  if (respJson.user_id === undefined) {
    throw httpsError("permission-denied", "Could not find user ID associated with token");
  }
  return respJson.user_id;
};

export const getUniversityDomain = (authObj: AuthData): string => {
  const email = authObj.token.email;
  if (!email) {
    throw httpsError("unauthenticated", "Email not found");
  }
  return email.split("@")[1];
};

export const generateToken = (payload: object, secret: string): string => {
  const stringPayload = JSON.stringify(payload);
  const base64Payload = Buffer.from(stringPayload).toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(base64Payload)
    .digest("base64url");
  const tokenObj = {
    payload: base64Payload,
    signature: signature,
  };
  return Buffer.from(JSON.stringify(tokenObj)).toString("base64url");
};

export const decodeToken = (token: string, secret: string, expectedKeys: string[]): object => {
  const tokenString = Buffer.from(token, "base64url").toString();
  const {payload, signature} = JSON.parse(tokenString);
  if (!payload || !signature) {
    throw new Error(`Invalid decoded token: ${tokenString}`);
  }
  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");
  if (signature !== expectedSignature) {
    throw new Error("Invalid token signature");
  }
  const stringPayload = Buffer.from(payload, "base64url").toString();
  const objPayload = JSON.parse(stringPayload) as object;
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(objPayload, key)) {
      throw new Error(`Could not find property: ${key}`);
    }
  }
  return objPayload;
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
