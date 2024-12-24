import {CallableRequest, HttpsError, onCall} from "firebase-functions/https";
import {assertAllKeys, assertLoggedIn, validateArg, firestore, storage, getUserId} from "./utils";
import {allTagsSet} from "./constants";
import {FieldValue} from "firebase-admin/firestore";
import {randomUUID} from "crypto";
import {getDownloadURL} from "firebase-admin/storage";

const createUpdatePostCommon = async (req: CallableRequest): Promise<{
  igMediaId: string,
  igUserId: string,
  title: string,
  description: string | null,
  imageUrl: string,
  startDate: number,
  endDate: number,
  tags: string[]
}> => {
  const authObj = assertLoggedIn(req.auth);
  assertAllKeys(req.data, ["igId", "title", "description", "imageUrl", "startDate", "endDate", "tags"]);

  const igId = String(req.data.igId);
  const title = String(req.data.title);
  const description = req.data.description === null ? null : String(req.data.description);
  const imageUrl = String(req.data.imageUrl);
  const startDate = Number(req.data.startDate);
  const endDate = Number(req.data.endDate);
  const tags = req.data.tags as string[];

  validateArg(igId, "igId", (arg) => /^\d+$/.test(arg as string));
  validateArg(title, "title", (arg) => (arg as string).length < 100 && (arg as string).length > 0);
  validateArg(title, "description", (arg) => (arg as string).length < 2000);
  validateArg(title, "imageUrl", (arg) => (arg as string).length < 200);
  validateArg([startDate, endDate], "dates", (arg) => (arg as number[])[0] < (arg as number[])[1]);
  validateArg(tags, "tags", (arg) => {
    if (!Array.isArray(arg)) return false;
    for (const item of arg) {
      if (!allTagsSet.has(item)) return false;
    }
    return true;
  });

  const userId = await getUserId(authObj);

  const response = await fetch(imageUrl);
  if (!response.ok) {
    throw new HttpsError("invalid-argument", "Failed to fetch image from imageUrl");
  }
  const imageBuffer = Buffer.from(await response.arrayBuffer());

  const storagePath = `posts/${userId}/${randomUUID()}`;
  const bucket = storage.bucket();
  const file = bucket.file(storagePath);
  await file.save(imageBuffer);
  const downloadUrl = await getDownloadURL(file);
  return {
    igMediaId: igId,
    igUserId: userId,
    title,
    description,
    imageUrl: downloadUrl,
    startDate,
    endDate,
    tags,
  };
};

export const createPost = onCall(async (req) => {
  const postPartialData = await createUpdatePostCommon(req);
  const postDoc = await firestore.collection("posts").add({
    ...postPartialData,
    createdAt: FieldValue.serverTimestamp(),
    rsvpCount: 0,
  });
  return postDoc.id;
});

export const updatePost = onCall(async (req) => {
  const postPartialData = await createUpdatePostCommon(req);
  const snapshot = await firestore.collection("posts").where("igMediaId", "==", postPartialData.igMediaId).get();
  if (snapshot.docs.length !== 1) {
    throw new HttpsError("invalid-argument", `Inconsistent length ${snapshot.docs.length} found`);
  }
  const doc = snapshot.docs[0];
  if (postPartialData.igUserId !== doc.data().igUserId) {
    throw new HttpsError("permission-denied", "Not allowed to access this ID");
  }
  await firestore.collection("posts").doc(doc.id).update(postPartialData);
  return doc.id;
});

export const deletePost = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  assertAllKeys(req.data, ["igId"]);
  const igId = String(req.data.igId);
  validateArg(igId, "igId", (arg) => /^\d+$/.test(arg as string));
  const userId = await getUserId(authObj);
  const snapshot = await firestore.collection("posts").where("igMediaId", "==", igId).get();
  if (snapshot.docs.length !== 1) {
    throw new HttpsError("invalid-argument", `Inconsistent length ${snapshot.docs.length} found`);
  }
  const doc = snapshot.docs[0];
  if (userId !== doc.data().igUserId) {
    throw new HttpsError("permission-denied", "Not allowed to access this ID");
  }
  await firestore.collection("posts").doc(doc.id).delete({exists: true});
});
