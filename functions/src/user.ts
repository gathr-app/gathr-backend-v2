import * as funcsV1 from "firebase-functions/v1";
import {firestore} from "./utils";

export const userOnCreate = funcsV1.auth.user().onCreate((user) => {
  firestore.collection("users").doc(user.uid).create({
    totalRsvps: 0,
  });
});
