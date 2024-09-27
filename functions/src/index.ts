import * as instagramFuncs from "./instagram";
import * as userFuncs from "./user";

import * as admin from "firebase-admin";

admin.initializeApp();

module.exports = {
  ...instagramFuncs,
  ...userFuncs,
};
