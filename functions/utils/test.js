const admin = require("firebase-admin");
admin.initializeApp({
  projectId: "gathr-v2-test"
});

const auth = admin.auth();
auth.getUser("hBVkijmKJve3sMiIOIE9MHpHkQm1").then((user) => {
  const claims = user.customClaims || {};
  console.log(claims);
  const claimsString = JSON.stringify(claims);
  const claimsSizeInBytes = new TextEncoder().encode(claimsString).length;
  console.log(`Custom claims size: ${claimsSizeInBytes} byte`);
});