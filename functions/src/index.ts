require("firebase-functions/logger/compat");
import * as admin from "firebase-admin";
admin.initializeApp();

import * as instagramFuncs from "./instagram";
import * as userFuncs from "./user";
import * as orgFuncs from "./org";

module.exports = {
  ...instagramFuncs,
  ...userFuncs,
  ...orgFuncs,
};
