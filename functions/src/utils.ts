import {HttpsError} from "firebase-functions/v2/https";
import {AuthData} from "firebase-functions/tasks";

export const constants = {
  INSTAGRAM_CLIENT_ID: "1289896682181359",
  INSTAGRAM_REDIRECT_URI: "https://getgathr.app/oauth",
};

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
    throw new HttpsError(
      "unauthenticated",
      "You have to be signed in to view this resource",
    );
  }
  return auth;
};

export const secondsSince1970: () => number = () => (
  Math.floor(Date.now() / 1000)
);
