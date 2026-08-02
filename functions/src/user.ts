import {HttpsError, onCall} from "firebase-functions/https";
import {FieldValue} from "firebase-admin/firestore";
import {onSchedule} from "firebase-functions/scheduler";

import {assertAllKeys, assertLoggedIn, firestore, getUniversityDomain, secondsSince1970, validateArg, auth} from "./utils";
import {allTagsSet, allMajorsSet} from "./constants";
import {z} from "zod";

export const createUser = onCall((req) => {
  const authObj = assertLoggedIn(req.auth);
  firestore.collection("users").doc(authObj.uid).create({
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
  const email = z.string().parse(authObj.token.email);
  const on = z.string().parse(req.data.on);
  const profileDocRef = firestore.collection("profileMappings").doc(on);
  const profileDoc = await profileDocRef.get();
  if (profileDoc.get("universityDomain") !== getUniversityDomain(authObj)) {
    throw new Error("Cannot join org from another domain");
  }
  const batch = firestore.batch();
  const memberMappingKey = `${on}_${email}`;
  batch.create(
    firestore.collection("memberMappings").doc(memberMappingKey),
    {
      by: email,
      on: on,
      at: FieldValue.serverTimestamp(),
    },
  );
  batch.update(
    profileDocRef,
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
  const email = z.string().parse(authObj.token.email);
  const on = z.string().parse(req.data.on);
  const profileDocRef = firestore.collection("profileMappings").doc(on);
  const profileDoc = await profileDocRef.get();
  if (profileDoc.get("universityDomain") !== getUniversityDomain(authObj)) {
    throw new Error("Cannot leave org from another domain");
  }
  const batch = firestore.batch();
  const memberMappingKey = `${on}_${email}`;
  batch.delete(
    firestore.collection("memberMappings").doc(memberMappingKey),
    {exists: true}
  );
  batch.update(
    profileDocRef,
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
  const docId = z.string().parse(req.data.docId);
  const occurrenceId = z.number().parse(req.data.occurrenceId);
  const email = z.string().parse(authObj.token.email);
  const rsvpMode = z.enum(["accepted", "declined", "tentative"]).default("accepted").parse(req.data.rsvpMode);
  const universityDomain = getUniversityDomain(authObj);
  const postDocRef = firestore.collection("posts").doc(docId);
  const postDoc = await postDocRef.get();
  if (!postDoc.exists) {
    throw new HttpsError("not-found", `Post ${docId} does not exist`);
  }
  const occurrences = z.array(z.object({
    occurrenceId: z.number(),
    startDate: z.number(),
    endDate: z.number(),
    location: z.string(),
  })).parse(postDoc.get("occurrences"));
  const targetOcc = occurrences.find((o) => o.occurrenceId === occurrenceId);
  if (targetOcc === undefined) {
    throw new HttpsError("not-found", `Occurrence ${occurrenceId} does not exist on post ${docId}`);
  }
  if (postDoc.get("universityDomain") !== universityDomain) {
    throw new HttpsError("permission-denied", `User ${email} cannot join ${docId}`);
  }
  const rsvpKey = `${docId}_${occurrenceId}_${email}`;
  await firestore.collection("rsvpMappings").doc(rsvpKey).set({
    by: email,
    on: docId,
    at: Date.now(),
    occurrenceId: occurrenceId,
    startDate: targetOcc.startDate,
    isFresh: true,
    status: rsvpMode,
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
    throw new Error("Undefined email");
  }
  const batch = firestore.batch();
  batch.delete(firestore.collection("users").doc(authObj.uid), {exists: true});
  const [
    memberSnapshot,
    fcmSnapshot,
    igTokSnapshot,
    rsvpSnap,
    attendanceSnap,
  ] = await Promise.all([
    firestore.collection("memberMappings").where("by", "==", email).get(),
    firestore.collection("fcmTokens").where("user", "==", authObj.uid).get(),
    firestore.collection("nonLicensedTokenStore").where("email", "==", authObj.token.email).get(),
    firestore.collection("rsvpMappings").where("by", "==", email).get(),
    firestore.collection("attendanceMappings").where("by", "==", email).get(),
  ]);
  memberSnapshot.docs.forEach((doc) => {
    const on = doc.get("on");
    batch.delete(doc.ref, {exists: true});
    batch.update(firestore.collection("memberLists").doc(on), {
      memberList: FieldValue.arrayRemove(email),
    });
    batch.update(firestore.collection("profileMappings").doc(on), {
      memberCount: FieldValue.increment(-1),
    });
  });
  fcmSnapshot.docs.forEach((doc) => {
    batch.delete(doc.ref, {exists: true});
  });
  igTokSnapshot.docs.forEach((doc) => {
    batch.delete(doc.ref, {exists: true});
  });
  rsvpSnap.docs.forEach((doc) => {
    batch.delete(doc.ref, {exists: true});
  });
  attendanceSnap.docs.forEach((doc) => {
    batch.delete(doc.ref, {exists: true});
  });
  await batch.commit();
  await auth.deleteUser(authObj.uid);
});
