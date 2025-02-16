const admin = require("firebase-admin");
admin.initializeApp({
  projectId: "gathr-v2-3afca"
});

const functions = require("firebase-functions");

await drive.permissions.create({
  fileId: "16RvNk4eZ23dYPBA-BFlliE53-LYybc2E",
  requestBody: {
    role: "writer", // "writer" gives edit access, use "reader" for view-only
    type: "user",
    emailAddress: "rajarithik1703@gmail.com",
  },
});