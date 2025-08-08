import admin from "firebase-admin";
import {getDownloadURL} from "firebase-admin/storage";
import sharp from "sharp";

const isProd = process.argv[2] === "prod";
const bucketName = isProd ? "gathr-v2-3afca.appspot.com" : "gathr-v2-test.firebasestorage.app";
if (isProd) {
  console.warn("USING PROD DATABASE. IF THIS IS AN ACCIDENT, YOU HAVE 5 SECONDS TO CANCEL.");
  await new Promise((res) => { setTimeout(res, 5000); });
}
admin.initializeApp({
  projectId: isProd ? "gathr-v2-3afca" : "gathr-v2-test",
});

const firestore = admin.firestore();
const storage = admin.storage();
const auth = admin.auth();
const bucket = storage.bucket(bucketName);

const batch = firestore.batch();

const newAllOrgsData = {};
const orgDocIdReplacements = {};
const orgClaimsMappings = {};
const postMediaIds = [];
const mediaIdDownloadUrlMappings = {};

console.log("Migrating orgs...");
const igProfileMappings = await firestore.collection("igProfileMappings").get();
for (const doc of igProfileMappings.docs) {
  const docData = doc.data();
  const docDataCopy = {...docData};
  delete docDataCopy.name;
  delete docDataCopy.username;
  const newDoc = firestore.collection("profileMappings").doc();
  batch.create(firestore.collection("nonLicensedIgProfileMappings").doc(), {
    igUserId: doc.id,
    orgId: newDoc.id,
  });
  batch.create(newDoc, {
    ...docDataCopy,
    igUserId: doc.id,
    fullName: docData.name,
    shortName: docData.username,
  });
  batch.delete(doc.ref, { exists: true });
  newAllOrgsData[newDoc.id] = {
    bio: docData.bio,
    fullName: docData.name,
    shortName: docData.username,
    igUserId: doc.id,
  };
  orgDocIdReplacements[doc.id]  = newDoc.id;
  orgClaimsMappings[docData.mostRecentAdmin] = newDoc.id;
}

console.log("Migrating post files...");
const [postFiles_] = await bucket.getFiles({
  prefix: "posts/"
});
const postFiles = postFiles_.filter((f) => !f.name.endsWith("/"));
for (const postFile of postFiles) {
  const [_, igUserId, igMediaId, idx_] = postFile.name.split("/");
  const idx = idx_.replaceAll(".jpg", "");
  const [fileBuffer] = await postFile.download();
  const { width, height } = await sharp(fileBuffer).metadata();
  const newPath = `posts/${orgDocIdReplacements[igUserId]}/instagram_${igMediaId}/image_${idx}`;
  await postFile.move(newPath);
  if (mediaIdDownloadUrlMappings[igMediaId] === undefined) {
    mediaIdDownloadUrlMappings[igMediaId] = []
  }
  const downloadUrl = await getDownloadURL(bucket.file(newPath));
  mediaIdDownloadUrlMappings[igMediaId].push({
    url: downloadUrl,
    thumbUrl: downloadUrl,
    type: "image",
    storageIdx: idx,
    width: width,
    height: height,
  });
}

console.log("Migrating profile pic files...");
const [profilePicFiles_] = await bucket.getFiles({
  prefix: "profilePics/"
});
const profilePicFiles = profilePicFiles_.filter((f) => !f.name.endsWith("/"));
for (const profilePicFile of profilePicFiles) {
  const [_, igUserId] = profilePicFile.name.split("/");
  await profilePicFile.move(`profilePics/${orgDocIdReplacements[igUserId]}`);
}

console.log("Preparing other firestore writes...");
const allPosts = await firestore.collection("posts").get();
for (const doc of allPosts.docs) {
  const docData = doc.data();
  batch.update(doc.ref, {
    mediaId: `instagram_${docData.igMediaId}`,
    orgId: orgDocIdReplacements[docData.igUserId],
    mediaUrls: mediaIdDownloadUrlMappings[docData.igMediaId],
    updateCount: docData.iCalSequence,
    igMediaId: admin.firestore.FieldValue.delete(),
    igUserId: admin.firestore.FieldValue.delete(),
    imageUrls: admin.firestore.FieldValue.delete(),
    iCalSequence: admin.firestore.FieldValue.delete(),
  });
  postMediaIds.push(docData.igMediaId);
}

batch.set(firestore.collection("allOrgs").doc("ufl.edu"), newAllOrgsData);
batch.set(firestore.collection("allOrgsUpdates").doc("ufl.edu"), { update: new Date().getTime() });

const memberMappings = await firestore.collection("memberMappings").get();
for (const doc of memberMappings.docs) {
  const docData = doc.data();
  batch.update(doc.ref, {
    on: orgDocIdReplacements[docData.on]
  });
}

const memberLists = await firestore.collection("memberLists").get();
for (const doc of memberLists.docs) {
  const docData = doc.data();
  const newDoc = firestore.collection("memberLists").doc(orgDocIdReplacements[doc.id]);
  batch.create(newDoc, docData);
  batch.delete(doc.ref, { exists: true });
}

const rsvps = await firestore.collection("attendances").get();
for (const doc of rsvps.docs) {
  batch.create(
    firestore.collection("rsvps").doc(doc.id),
    doc.data()
  );
  batch.delete(doc.ref);
}

await firestore.collection("metadata").doc("licenseMappings").create({
  licensed: ["sfcollege.edu"],
  nonLicensed: ["ufl.edu", "gmail.com"]
})

console.log("Attempting to write to firestore...");
await batch.commit();

console.log("Setting claims data...");
for (const email in orgClaimsMappings) {
  const user = await auth.getUserByEmail(email);
  const existingClaims = user.customClaims ?? {};
  await auth.setCustomUserClaims(user.uid, {
    ...existingClaims,
    o: orgClaimsMappings[email],
  });
}

console.log("Done.");