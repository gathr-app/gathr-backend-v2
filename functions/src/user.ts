import {HttpsError, onCall} from "firebase-functions/https";
import {FieldValue} from "firebase-admin/firestore";
import {onSchedule} from "firebase-functions/scheduler";

import {assertAllKeys, assertLoggedIn, firestore, getUniversityDomain, secondsSince1970, validateArg, auth} from "./utils";
import {allTagsSet, allMajorsSet} from "./constants";

export const createUser = onCall((req) => {
  const authObj = assertLoggedIn(req.auth);
  firestore.collection("users").doc(authObj.uid).create({
    totalRsvps: 0,
    gradYear: String(new Date().getFullYear()),
    major: "Accounting",
    tags: [],
    isInit: true,
  });
});

export const onboardUser = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  assertAllKeys(req.data, ["major", "gradYear", "tags"]);
  const major = String(req.data.major);
  const gradYear = String(req.data.gradYear);
  const tags = req.data.tags as string[];
  validateArg(tags, "tags", (arg) => {
    if (!Array.isArray(arg)) return false;
    for (const item of arg) {
      if (!allTagsSet.has(item)) return false;
    }
    return true;
  });
  validateArg(major, "major", (arg) => allMajorsSet.has(arg as string));
  validateArg(gradYear, "gradYear", (arg) => {
    const years = Array.from({length: 6}, (_, idx) => String(idx + new Date().getFullYear()));
    const yearSet = new Set(years);
    return yearSet.has(arg as string);
  });
  const isInit = FieldValue.delete();
  await firestore.collection("users").doc(authObj.uid).update({major, gradYear, tags, isInit});
});

export const joinOrg = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const email = authObj.token.email;
  if (email === undefined) {
    throw new HttpsError("internal", "Email undefined");
  }
  assertAllKeys(req.data, ["on"]);
  const on = String(req.data.on);
  const igDocRef = firestore.collection("igProfileMappings").doc(on);
  const igDoc = await igDocRef.get();
  if (!igDoc.exists) {
    throw new HttpsError("invalid-argument", "Org ID does not exist");
  }
  if (igDoc.data()?.universityDomain !== getUniversityDomain(authObj)) {
    throw new HttpsError("permission-denied", "Cannot join org from another domain");
  }
  const memberMappingCollection = firestore.collection("memberMappings");
  const memberSnapshot = await memberMappingCollection
    .where("by", "==", email)
    .where("on", "==", on)
    .get();
  if (!memberSnapshot.empty) {
    throw new HttpsError("invalid-argument", "You have already joined this organization");
  }

  const batch = firestore.batch();
  batch.create(
    memberMappingCollection.doc(),
    {
      by: email,
      on: on,
      at: FieldValue.serverTimestamp(),
    },
  );
  batch.update(
    firestore.collection("users").doc(authObj.token.uid),
    {joinedCount: FieldValue.increment(1)},
  );
  batch.update(
    igDocRef,
    {memberCount: FieldValue.increment(1)},
  );
  batch.update(
    firestore.collection("memberLists").doc(on),
    {memberList: FieldValue.arrayUnion(email)},
  );
  await batch.commit();
});

export const leaveOrg = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const email = authObj.token.email;
  if (email === undefined) {
    throw new HttpsError("internal", "Email undefined");
  }
  assertAllKeys(req.data, ["on"]);
  const on = String(req.data.on);
  const igDocRef = firestore.collection("igProfileMappings").doc(on);
  const igDoc = await igDocRef.get();
  if (!igDoc.exists) {
    throw new HttpsError("invalid-argument", "Org ID does not exist");
  }
  if (igDoc.data()?.universityDomain !== getUniversityDomain(authObj)) {
    throw new HttpsError("permission-denied", "Cannot leave org from another domain");
  }
  const memberMappingCollection = firestore.collection("memberMappings");
  const memberSnapshot = await memberMappingCollection
    .where("by", "==", email)
    .where("on", "==", on)
    .get();
  if (memberSnapshot.docs.length > 1) {
    throw new HttpsError("internal", `Inconsistent member mapping length ${memberSnapshot.docs.length}`);
  }
  if (memberSnapshot.empty) {
    throw new HttpsError("invalid-argument", "You have not yet joined this organization");
  }

  const batch = firestore.batch();
  batch.delete(
    memberSnapshot.docs[0].ref,
    {exists: true}
  );
  batch.update(
    firestore.collection("users").doc(authObj.token.uid),
    {joinedCount: FieldValue.increment(-1)},
  );
  batch.update(
    igDocRef,
    {memberCount: FieldValue.increment(-1)},
  );
  batch.update(
    firestore.collection("memberLists").doc(on),
    {memberList: FieldValue.arrayRemove(email)},
  );
  await batch.commit();
});

export const addEvent = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  assertAllKeys(req.data, ["docId"]);
  const email = authObj.token.email;
  if (email === undefined) {
    throw new HttpsError("internal", "Undefined email");
  }
  const rsvpMode = req.data.rsvpMode = String(req.data.rsvpMode ?? "accepted");
  if (!["accepted", "tentative", "declined"].includes(rsvpMode)) {
    throw new HttpsError("invalid-argument", `Invalid RSVP argument: ${rsvpMode}`);
  }
  const docId = String(req.data.docId);
  const universityDomain = getUniversityDomain(authObj);
  const postDocRef = firestore.collection("posts").doc(docId);
  const doc = await postDocRef.get();
  if (doc.data()?.universityDomain !== universityDomain) {
    throw new HttpsError("permission-denied", `User ${email} cannot join ${docId}`);
  }
  const attendanceDocRef = firestore.collection("attendances").doc(docId);
  await attendanceDocRef.update({
    accepted: FieldValue.arrayRemove(email),
    declined: FieldValue.arrayRemove(email),
    tentative: FieldValue.arrayRemove(email),
    notResponded: FieldValue.arrayRemove(email),
    [rsvpMode]: FieldValue.arrayUnion(email),
  });
});

export const uploadFcm = onCall(async (req) => {
  const authObj = req.auth;
  if (authObj === undefined) return;
  assertAllKeys(req.data, ["tok"]);
  const tok = String(req.data.tok);
  const collection = firestore.collection("fcmTokens");
  const snapshot = await collection.where("tok", "==", tok).get();
  await Promise.all(snapshot.docs.map((doc) => doc.ref.delete()));
  await firestore.collection("fcmTokens").add({
    timestamp: secondsSince1970(),
    user: authObj.uid,
    tok: tok,
  });
});

export const deleteOldFcm = onSchedule("0 0 * * *", async () => {
  const BATCH_SIZE = 500;
  const EXPIRATION_TIME = 23328000; // 60 * 60 * 24 * 270
  const now = secondsSince1970();

  let snapshot = await firestore.collection("fcmTokens")
    .where("timestamp", "<", now - EXPIRATION_TIME)
    .limit(BATCH_SIZE)
    .get();
  while (!snapshot.empty) {
    const batch = firestore.batch();
    snapshot.docs.forEach((doc) => {
      batch.delete(doc.ref);
    });
    await batch.commit();
    snapshot = await firestore.collection("fcmTokens")
      .where("timestamp", "<", now - EXPIRATION_TIME)
      .limit(BATCH_SIZE)
      .get();
  }
});

export const deleteUser = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const email = authObj.token.email;
  if (email === undefined) {
    throw new HttpsError("internal", "Undefined email");
  }
  const promises: Promise<unknown>[] = [];
  promises.push(firestore.collection("users").doc(authObj.uid).delete({exists: true}));
  const [
    memberSnapshot,
    fcmSnapshot,
    attendanceSnapshot1,
    attendanceSnapshot2,
    attendanceSnapshot3,
    attendanceSnapshot4,
  ] = await Promise.all([
    firestore.collection("memberMappings").where("by", "==", email).get(),
    firestore.collection("fcmTokens").where("user", "==", authObj.uid).get(),
    firestore.collection("attendances").where("accepted", "array-contains", email).get(),
    firestore.collection("attendances").where("declined", "array-contains", email).get(),
    firestore.collection("attendances").where("tentative", "array-contains", email).get(),
    firestore.collection("attendances").where("notResponded", "array-contains", email).get(),
  ]);
  memberSnapshot.docs.forEach((doc) => {
    const on = doc.data().on;
    promises.push(doc.ref.delete({exists: true}));
    promises.push(firestore.collection("memberLists").doc(on).update({
      memberList: FieldValue.arrayRemove(email),
    }));
    promises.push(firestore.collection("igProfileMappings").doc(on).update({
      memberCount: FieldValue.increment(-1),
    }));
  });
  fcmSnapshot.docs.forEach((doc) => {
    promises.push(doc.ref.delete({exists: true}));
  });
  attendanceSnapshot1.docs.forEach((doc) => {
    promises.push(doc.ref.update({ accepted: FieldValue.arrayRemove(email) }));
  });
  attendanceSnapshot2.docs.forEach((doc) => {
    promises.push(doc.ref.update({ declined: FieldValue.arrayRemove(email) }));
  });
  attendanceSnapshot3.docs.forEach((doc) => {
    promises.push(doc.ref.update({ tentative: FieldValue.arrayRemove(email) }));
  });
  attendanceSnapshot4.docs.forEach((doc) => {
    promises.push(doc.ref.update({ notResponded: FieldValue.arrayRemove(email) }));
  });
  promises.push(auth.deleteUser(authObj.uid));
  await Promise.all(promises);
});
