import admin from "firebase-admin";
admin.initializeApp({
  projectId: "gathr-v2-test",
});

const firestore = admin.firestore();
const auth = admin.auth();

const user = await auth.getUserByEmail("raja.rithik@ufl.edu");
const currentClaims = user.customClaims ?? {};
await auth.setCustomUserClaims(user.uid, {
  ...currentClaims,
  o: "YiaONf0u3mnVYFNM8W2M"
})