import * as funcsV1 from "firebase-functions/v1";
import {getFirestore} from "firebase-admin/firestore";

export const userOnCreate = funcsV1.auth.user().onCreate((user, _) => {
  const firestore = getFirestore();
  firestore.collection("users").doc(user.uid).create({
    totalRsvps: 0,
  });
});
