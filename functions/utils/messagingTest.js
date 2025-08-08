import admin from "firebase-admin";
admin.initializeApp({
  projectId: "gathr-v2-test"
});

const payload = {
  notification: {
    title: "test post",
    body: "test body",
  },
  data: {
    mode: "create",
    igMediaId: "18045426161039882",
  },
  apns: {
    payload: {
      aps: {
        sound: "default",
      },
    },
  },
  android: {
    notification: {
      sound: "default",
    },
  },
};
await admin.messaging().sendEachForMulticast({
  ...payload,
  tokens: ["eIwdKf-xTY-Ai1LlVfVsCM:APA91bH-N23um1yw4_aDLtBMkhQqhMgr62qFoVZlE0F9NGeUnZ-t-4-HFqANyQTi-zNCqOiN-jdn38yfy7E-iEWlhz0vgB1Xefm428fUT6-k-3wpoVVj_8U"],
});
console.log("Done");