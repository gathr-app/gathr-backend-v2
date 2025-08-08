import admin from "firebase-admin";

const isProd = process.argv[2] === "prod";
const bucketName = isProd ? "gathr-v2-3afca.appspot.com" : "gathr-v2-test.firebasestorage.app";
if (isProd) {
  console.warn("USING PROD DATABASE. IF THIS IS AN ACCIDENT, YOU HAVE 5 SECONDS TO CANCEL.");
  await new Promise((res) => { setTimeout(res, 5000); });
}
admin.initializeApp({
  projectId: isProd ? "gathr-v2-3afca" : "gathr-v2-test",
});

const storage = admin.storage();
const auth = admin.auth();
const bucket = storage.bucket(bucketName);
const firestore = admin.firestore();

// console.log("Listing...")
// const users = await auth.listUsers();
// for (const user of users.users) {
//     if (user.uid !== "fv8TKSAX4MOB8SJ10EyLvUEzakq2") { continue; }
//     const claims = user.customClaims ?? {};
//     if (claims.ig) {
//         console.log("Restoring user...");
//         const igToken = claims.ig;
//         const profileUrl = `https://graph.instagram.com/v22.0/me?fields=user_id,username,name,profile_picture_url&access_token=${igToken}`;
//         const response = await fetch(profileUrl);
//         if (response.ok) {
//             const profileData = await response.json();
//             const user_id = profileData.user_id;
//             const profilePictureUrl = profileData.profile_picture_url;
//             const snapshot = await firestore.collection("nonLicensedIgProfileMappings").where("igUserId", "==", user_id).get();
//             const orgId = snapshot.docs[0]?.data()?.orgId;
//             if (!orgId) {
//                 throw new Error(`No org found for user_id: ${user_id}`);
//             }
//             const storagePath = `profilePics/${orgId}`;
//             const file = bucket.file(storagePath);
//             const imageResp = await fetch(profilePictureUrl);
//             const imageBuffer = Buffer.from(await imageResp.arrayBuffer());
//             await file.save(imageBuffer);
//         } else {
//             console.error(response.status, response.statusText);
//         }
//     }
// }

const storagePath = `profilePics/vvI59cp5Gmukz0uQ2HEQ`;
const file = bucket.file(storagePath);
const imageResp = await fetch("https://scontent-atl3-3.cdninstagram.com/v/t51.2885-19/368450214_1446118352850847_5657244832418367478_n.jpg?efg=eyJ2ZW5jb2RlX3RhZyI6InByb2ZpbGVfcGljLmRqYW5nby4zNzIuYzIifQ&_nc_ht=scontent-atl3-3.cdninstagram.com&_nc_cat=107&_nc_oc=Q6cZ2QH9NfppyL7NO01D_Zrs8SjKIf5WcB08f7FNbBnjVCK5KBl_sNI5ZqtrOCtLn-SUKFo&_nc_ohc=fdL576PDf38Q7kNvwFVxC2H&_nc_gid=r8qHKddYnvlhKatXIMAtcQ&edm=AP4sbd4BAAAA&ccb=7-5&oh=00_AfRMwm0ObAdUWp7V-H8T8ugwW68yU1pu-eplqKeur38e-g&oe=6892E27B&_nc_sid=7a9f4b");
const imageBuffer = Buffer.from(await imageResp.arrayBuffer());
await file.save(imageBuffer);