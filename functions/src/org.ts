import {CallableRequest, HttpsError, onCall} from "firebase-functions/https";
import {assertAllKeys, assertLoggedIn, validateArg, firestore, storage, getOrgDetailsFromAuth, getUniversityDomain, auth, sendPushNotifToMemberList, getUserTimeZone, checkIsLicensed} from "./utils";
import {allCategoriesSet, allMajorsSet, allTagsSet, EMAIL_APP_PASSWORD, PROJECT_ID, appConstants} from "./constants";
import {FieldValue} from "firebase-admin/firestore";
import {getDownloadURL} from "firebase-admin/storage";
import {UserRecord} from "firebase-admin/auth";
import {AuthData} from "firebase-functions/tasks";
import * as nodemailer from "nodemailer";

import qrcode = require("qrcode-generator");
import Mail = require("nodemailer/lib/mailer");

const sendAttendanceFormMail = async (authObj: AuthData, formId: string, title: string) => {
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: "gathrteamuf@gmail.com",
      pass: process.env.EMAIL_APP_PASSWORD,
    },
  });

  const gathrFormUrl = `https://getgathr.app/app/home?formId=${formId}`;
  const googleFormUrl = `https://accounts.google.com/AccountChooser?continue=https://docs.google.com/forms/d/${formId}/edit&Email=${authObj.token.email}`;
  const qr = qrcode(6, "M"); // code type 6 with medium
  qr.addData(gathrFormUrl);
  qr.make();
  const pngData: string = qr.createDataURL(8, 16).replace("image/gif", "image/png");

  const mailOptions: Mail.Options = {
    from: "gathrteamuf@gmail.com",
    to: authObj.token.email,
    subject: `${title} - Event Created`,
    html: `
<div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto;">
<img src="${pngData}" alt="QR Code" style="max-width: 100%; height: auto; margin-right: auto; margin-left: auto; display: block;" />
<h2 style="margin-top: 20px;">${title} - Event Successfully Created</h2>
<p>The QR code above can be used to test the auto-filling attendance form. It has also been sent as an attachment for your convenience—use it to take attendance for your event!</p>
<p>
  The attendance QR code resolves to this link, in case you'd like to generate your own QR with custom styles:<br>
  <a href="${gathrFormUrl}" target="_blank" style="color: #007bff; text-decoration: none;">${gathrFormUrl}</a>
</p>
<p>
  If you need more details from attendees, you can edit the underlying Google Form at:<br>
  <a href="${googleFormUrl}" target="_blank" style="color: #007bff; text-decoration: none;">${googleFormUrl}</a>
</p>
<p style="margin-bottom: 2px;"><strong>Important:</strong> Do not provide the raw Google Form link to attendees, as it will not autofill their name and email. In order to ensure autofill functionality:</p>
<ul style="padding-left: 20px; margin-top: 0; margin-bottom: 16px;">
  <li>Use the Gathr attendance form link above or the attached QR code.</li>
  <li>We have added the <strong>Name</strong> and <strong>Email</strong> fields for you. Ensure that, if accidentally deleted, that you add these fields back.</li>
  <li>You can add any other questions to this form, and we will automatically track them for you!</li>
</ul>
<p>
  You can view this event under the <strong>Create</strong> tab in the Gathr app. <br>
  For a complete overview of attendance across all your events, visit the <strong>Stats</strong> tab.
</p>
</div>
    `,
    attachments: [
      {
        filename: `${title.toLowerCase().replaceAll(" ", "-")}.png`,
        content: pngData.split(",")[1],
        contentType: "image/png",
        encoding: "base64",
      },
    ],
  };
  await transporter.sendMail(mailOptions);
};

export const setLicensedOrgClaimsIfPresent = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const isLicensed = await checkIsLicensed(authObj);
  if (!isLicensed) {
    throw new HttpsError("permission-denied", "This domain is not licensed");
  }
  const user = await auth.getUser(authObj.uid);
  const snapshot = await firestore.collection("licensedOrgOwnerMappings").where("email", "==", authObj.token.email).get();
  const orgData = snapshot.docs[0]?.data();
  if (!orgData) {
    throw new HttpsError("permission-denied", "User does not have an organization");
  }
  const existingClaims = user.customClaims ?? {};
  const newClaims = {
    ...existingClaims,
    o: orgData.orgId,
  };
  await auth.setCustomUserClaims(authObj.uid, newClaims);
});

export const sendMail = onCall({secrets: [EMAIL_APP_PASSWORD]}, async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: "gathrteamuf@gmail.com",
      pass: process.env.EMAIL_APP_PASSWORD,
    },
  });
  let mailOptions: Mail.Options;
  if (req.data.mode === "attendance") {
    mailOptions = {
      from: "gathrteamuf@gmail.com",
      to: authObj.token.email,
      subject: `${req.data.title} - Attendance`,
      text: "Attendance data for this event is attached as a CSV file.",
      attachments: [
        {
          filename: `${req.data.title.toLowerCase().replaceAll(" ", "-")}.csv`,
          content: Buffer.from("\uFEFF" + req.data.csvContent).toString("base64"),
          contentType: "text/csv; charset=utf-8",
          encoding: "base64",
        },
      ],
    };
  } else {
    return;
  }
  await transporter.sendMail(mailOptions);
});

const formatDateLocal = (date: number, tz: string) => {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
};

const sendCreateUpdateDeleteMessage = async (mode: "create" | "update" | "delete", recipients: string[], authObj: AuthData, docId: string, orgId: string, updateMessage: string, title: string, location: string, startDate: number, endDate: number, oldTitle?: string, oldLocation?: string, oldStart?: number, oldEnd?: number): Promise<boolean> => {
  const doc = await firestore.collection("profileMappings").doc(orgId).get();
  const orgName = doc.data()?.shortName as string | undefined;
  if (orgName === undefined) {
    throw new Error("Organization name not found");
  }
  try {
    const tz = getUserTimeZone(authObj);
    /* eslint-disable @typescript-eslint/no-non-null-assertion */
    const msgData: Record<string, string> = mode === "create" ? {
      mode: "respondCreate",
      docId: docId,
      title: title,
      location: location,
      startDate: String(startDate),
      endDate: String(endDate),
    } : mode === "update" ? {
      mode: "respondUpdate",
      docId: docId,
      title: title,
      location: location,
      startDate: String(startDate),
      endDate: String(endDate),
      oldTitle: oldTitle!,
      oldLocation: oldLocation!,
      oldStart: String(oldStart!),
      oldEnd: String(oldEnd!),
    } : {
      mode: "respondDelete",
      docId: docId,
      oldTitle: oldTitle!,
      oldLocation: oldLocation!,
      oldStart: String(oldStart!),
      oldEnd: String(oldEnd!),
    };
    /* eslint-enable @typescript-eslint/no-non-null-assertion */
    let msgNotification;
    if (mode === "create") {
      msgNotification = {
        title: `[New Event from ${orgName}] ${title} is happening on ${formatDateLocal(startDate, tz)}`,
        body: "Click to RSVP!",
      };
    } else if (mode === "update") {
      const timeChange =
        startDate === oldStart && endDate === oldEnd ? null :
          startDate === oldStart ? "Event duration changed" :
            `Rescheduled to ${formatDateLocal(startDate, tz)}`;
      const locationChange = location === oldLocation ? null : location;
      const changeMsg =
        timeChange === null && locationChange === null ? "" : // frontend should not allow this
          timeChange === null ? `Location changed to ${locationChange}. Please click to RSVP again.` :
            locationChange === null ? `${timeChange}. Please click to RSVP again.` :
              `${timeChange} and location changed to ${locationChange}. Please click to RSVP again.`;
      const changeMsgWithUpdateMsg = updateMessage === "" ? changeMsg : `${changeMsg}\nOrganizer message: ${updateMessage}`;
      msgNotification = {
        title: `[Event Update by ${orgName}] ${title}`,
        body: changeMsgWithUpdateMsg,
      };
    } else {
      msgNotification = {
        title: `[Event Canceled by ${orgName}] ${title}`,
        body: updateMessage !== "" ? `Organizer message: ${updateMessage}` : "The event has been removed from your calendar.",
      };
    }
    await sendPushNotifToMemberList(recipients, {
      notification: msgNotification,
      data: msgData,
      android: {
        priority: "high",
      },
      apns: {
        payload: {
          aps: {
            sound: "default",
            contentAvailable: true,
          },
        },
        headers: {
          "apns-push-type": "alert",
          "apns-priority": "10",
        },
      },
    });
    return true;
  } catch (error) {
    console.warn(error);
    return false;
  }
};

interface PostPartialData {
  mediaId: string,
  orgId: string,
  title: string,
  description: string | null,
  mediaUrls?: string[],
  startDate: number,
  endDate: number,
  location: string,
  tags: string[],
  permalink: string,
  universityDomain: string,
}
const createUpdatePostCommon = async (req: CallableRequest): Promise<PostPartialData> => {
  const authObj = assertLoggedIn(req.auth);
  const universityDomain = getUniversityDomain(authObj);
  assertAllKeys(req.data, ["mediaId", "title", "description", "mediaFileNames", "startDate", "endDate", "location", "tags", "permalink"]);
  const mediaId = String(req.data.mediaId);
  const title = String(req.data.title);
  const description = req.data.description === null ? null : String(req.data.description);
  const mediaFileNames = req.data.mediaFileNames as { name: string, width: number, height: number }[];
  const startDate = Number(req.data.startDate);
  const endDate = Number(req.data.endDate);
  const location = String(req.data.location);
  const tags = req.data.tags as string[];
  const permalink = String(req.data.permalink);
  validateArg(title, "title", (arg) => (arg as string).length <= 100 && (arg as string).length > 0);
  validateArg(description, "description", (arg) => arg === null || (arg as string).length <= 2500);
  validateArg(mediaFileNames, "mediaFileNames", (arg) => {
    if (!Array.isArray(arg)) return false;
    if (arg.length > appConstants.MAX_MEDIA_PER_POST) return false; // max media per post
    for (const item of arg) {
      if (typeof item.name !== "string") return false;
      if (typeof item.width !== "number") return false;
      if (typeof item.height !== "number") return false;
    }
    return true;
  });
  validateArg([startDate, endDate], "dates", (arg) => (arg as number[])[0] < (arg as number[])[1]);
  validateArg(tags, "tags", (arg) => {
    if (!Array.isArray(arg)) return false;
    for (const item of arg) {
      if (!allTagsSet.has(item)) return false;
    }
    if (arg.length > 5) return false;
    return true;
  });
  validateArg(location, "location", (arg) => (arg as string).length <= 200);
  validateArg(permalink, "permalink", (arg) => {
    if (arg === "manual") return true;
    if (typeof arg !== "string" || arg.length > 100) return false;
    const url = new URL(arg);
    if (url.protocol !== "https:") return false;
    return true;
  });
  const {orgId} = await getOrgDetailsFromAuth(authObj);

  const postPartialData: PostPartialData = {
    mediaId: mediaId,
    orgId: orgId,
    title,
    description,
    startDate,
    endDate,
    location,
    tags,
    permalink,
    universityDomain,
  };
  if (!req.data.filesUnchanged) {
    const bucket = storage.bucket();
    const newFileUrlsAfterMoving = mediaFileNames.map(async (mediaFileName) => {
      const oldPath = `temppost/${orgId}/${mediaFileName.name}`;
      const newPath = `posts/${orgId}/${mediaId}/${mediaFileName.name}_${mediaFileName.width}_${mediaFileName.height}`;
      const oldFile = bucket.file(oldPath);
      let [exists] = await oldFile.exists();
      if (!exists) {
        throw new HttpsError("invalid-argument", `Source file ${mediaFileName.name} does not exist`);
      }
      await oldFile.copy(newPath);
      const newFile = bucket.file(newPath);
      [exists] = await newFile.exists();
      if (!exists) {
        throw new Error(`Destination file ${mediaFileName.name} does not exist`);
      }
      return getDownloadURL(newFile);
    });
    const fileCleanUpPromises = bucket.getFiles({
      prefix: `posts/${orgId}/${mediaId}/`,
    }).then(([files]) => {
      const unwantedFiles = files.filter((file) => !mediaFileNames.map((mediaFile) => mediaFile.name).includes(file.name.split("/").pop() ?? ""));
      return Promise.all(unwantedFiles.map((file) => file.delete()));
    });
    const [mediaUrls] = await Promise.all([
      Promise.all(newFileUrlsAfterMoving),
      fileCleanUpPromises,
    ]);
    postPartialData.mediaUrls = mediaUrls;
  }
  return postPartialData;
};

export const createPost = onCall({serviceAccount: `gathr-events@${PROJECT_ID}.iam.gserviceaccount.com`, secrets: [EMAIL_APP_PASSWORD]}, async (req) => {
  const authObj = assertLoggedIn(req.auth);
  if (req.data.filesUnchanged) {
    throw new Error("The `filesUnchanged` option is not allowed");
  }
  const postPartialData = await createUpdatePostCommon(req);
  const formId = crypto.randomUUID();
  const postDoc = await firestore.collection("posts").add({
    ...postPartialData,
    createdAt: FieldValue.serverTimestamp(),
    rsvpCount: 0,
    updateCount: 0,
  });
  const doc = await firestore.collection("memberLists").doc(postPartialData.orgId).get();
  const memberData = doc.data();
  if (memberData === undefined) throw new Error("Undefined member data");
  const memberList = memberData.memberList;
  const batch = firestore.batch();
  batch.create(firestore.collection("rsvps").doc(postDoc.id), {
    accepted: [],
    declined: [],
    tentative: [],
    notResponded: memberList,
    formId: formId,
    startDateWithEntropy: postPartialData.startDate + Math.random(), // prevent collisions during pagination
    points: 0,
  });
  batch.create(firestore.collection("attendanceFormConfigs").doc(), {
    title: postPartialData.title,
    univesityDomain: getUniversityDomain(authObj),
    formId: formId,
  });
  await Promise.all([
    batch.commit(),
    sendAttendanceFormMail(authObj, formId, postPartialData.title),
  ]);
  await sendCreateUpdateDeleteMessage("create", memberList, authObj, postDoc.id, postPartialData.orgId, "", postPartialData.title, postPartialData.location, postPartialData.startDate, postPartialData.endDate);
  return {
    docId: postDoc.id,
    mediaUrls: postPartialData.mediaUrls,
  };
});

export const updatePost = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  validateArg(req.data.updateMessage, "updateMessage", (arg) => String(arg).length <= 500);
  const postPartialData = await createUpdatePostCommon(req);
  const snapshot = await firestore.collection("posts").where("mediaId", "==", postPartialData.mediaId).get();
  if (snapshot.docs.length !== 1) {
    throw new HttpsError("invalid-argument", `Inconsistent length ${snapshot.docs.length} found`);
  }
  const doc = snapshot.docs[0];
  const docData = doc.data();
  if (postPartialData.orgId !== docData.orgId) {
    throw new HttpsError("permission-denied", "Not allowed to access this ID");
  }
  await doc.ref.update({
    ...postPartialData,
    updateCount: FieldValue.increment(1),
  });
  const rsvpDocRef = firestore.collection("rsvps").doc(doc.id);
  const rsvpDoc = await rsvpDocRef.get();
  const rsvpData = rsvpDoc.data();
  if (rsvpData === undefined) throw new Error("Undefined rsvp data");
  const allAttendees = [
    ...rsvpData.accepted,
    ...rsvpData.tentative,
    ...rsvpData.declined,
    ...rsvpData.notResponded,
  ];
  await rsvpDocRef.update({
    accepted: [],
    declined: [],
    tentative: [],
    notResponded: allAttendees,
  });
  await sendCreateUpdateDeleteMessage("update", allAttendees, authObj, doc.id, postPartialData.orgId, String(req.data.updateMessage), postPartialData.title, postPartialData.location, postPartialData.startDate, postPartialData.endDate, docData.title, docData.location, docData.startDate, docData.endDate);
  return {
    docId: doc.id,
    mediaUrls: postPartialData.mediaUrls ?? docData.mediaUrls,
  };
});

export const deletePost = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  assertAllKeys(req.data, ["mediaId"]);
  const mediaId = String(req.data.mediaId);
  validateArg(req.data.updateMessage, "updateMessage", (arg) => String(arg).length <= 500);
  const {orgId} = await getOrgDetailsFromAuth(authObj);
  const snapshot = await firestore.collection("posts").where("mediaId", "==", mediaId).get();
  if (snapshot.docs.length !== 1) {
    throw new HttpsError("invalid-argument", `Inconsistent length ${snapshot.docs.length} found`);
  }
  const doc = snapshot.docs[0];
  const docData = doc.data();
  if (orgId !== docData.orgId) {
    throw new HttpsError("permission-denied", "Not allowed to access this ID");
  }
  const rsvpDoc = await firestore.collection("rsvps").doc(doc.id).get();
  const rsvpData = rsvpDoc.data();
  if (rsvpData === undefined) throw new Error("Undefined rsvp data");
  const allAttendees = [
    ...rsvpData.accepted,
    ...rsvpData.tentative,
    ...rsvpData.declined,
    ...rsvpData.notResponded,
  ];
  const batch = firestore.batch();
  batch.delete(
    doc.ref,
    {exists: true},
  );
  batch.delete(
    firestore.collection("rsvps").doc(doc.id),
    {exists: true},
  );
  // we do the following 3 steps sequentially as a failure in parallel can cause problems
  await storage.bucket().getFiles({
    prefix: `posts/${orgId}/${mediaId}/`,
  }).then(([files]) => {
    return Promise.all(files.map((file) => file.delete()));
  });
  await batch.commit();
  await sendCreateUpdateDeleteMessage("delete", allAttendees, authObj, doc.id, orgId, String(req.data.updateMessage), "", "", 0, 0, docData.title, docData.location, docData.startDate, docData.endDate);
  return true;
});

export const updatePoints = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const points = parseInt(req.data.points);
  validateArg(points, "points", (arg) => !isNaN(arg as number));
  const {orgId} = await getOrgDetailsFromAuth(authObj);
  const doc = await firestore.collection("posts").doc(req.data.docId).get();
  if (doc.data()?.orgId !== orgId) {
    throw new HttpsError("permission-denied", "Not allowed to access this post");
  }
  await firestore.collection("rsvps").doc(req.data.docId).update({points});
});

export const updateOrg = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const majors = req.data.majors as string[] | undefined;
  const tags = req.data.tags as string[] | undefined;
  const createPostNotifs = req.data.createPostNotifs as boolean | undefined;
  validateArg(tags, "tags", (arg) => {
    if (arg === undefined) return true;
    if (!Array.isArray(arg)) return false;
    if (arg.includes("Other") && arg.length !== 1) {
      return false;
    }
    for (const item of arg) {
      if (!allCategoriesSet.has(item)) return false;
    }
    return true;
  });
  validateArg(majors, "majors", (arg) => {
    if (arg === undefined) return true;
    if (!Array.isArray(arg)) return false;
    for (const item of arg) {
      if (!allMajorsSet.has(item)) return false;
    }
    return true;
  });
  validateArg(createPostNotifs, "createPostNotifs", (arg) => typeof arg === "boolean" || arg === undefined);
  const {orgId} = await getOrgDetailsFromAuth(authObj);
  const newData: { [key: string]: unknown } = {};
  if (majors !== undefined) {
    newData.majors = majors;
  }
  if (tags !== undefined) {
    newData.tags = tags;
  }
  if (createPostNotifs !== undefined) {
    const user = await auth.getUser(authObj.uid);
    const oldClaims = user.customClaims ?? {};
    const newClaims = {
      ...oldClaims,
      in: !createPostNotifs,
    };
    await auth.setCustomUserClaims(authObj.uid, newClaims);
  }
  if (Object.keys(newData).length === 0) return;
  await firestore.collection("profileMappings").doc(orgId).update(newData);
});

export const getNamesForEmails = onCall(async (req) => {
  assertLoggedIn(req.auth);
  assertAllKeys(req.data, ["emails"]);
  const emails = req.data.emails as string[];
  validateArg(emails, "emails", (arg) => {
    if (!Array.isArray(arg)) return false;
    for (const item of arg) {
      if (typeof item !== "string") return false;
    }
    return true;
  });
  const namePromises = emails.map(async (email) => {
    let user: UserRecord;
    try {
      user = await auth.getUserByEmail(email);
    } catch {
      return null;
    }
    return user.displayName ?? null;
  });
  return Promise.all(namePromises);
});
