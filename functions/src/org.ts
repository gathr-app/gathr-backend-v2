import {CallableRequest, HttpsError, onCall, onRequest} from "firebase-functions/https";
import {assertAllKeys, assertLoggedIn, validateArg, firestore, storage, getIgUserFromAuth, getUniversityDomain, auth, provisionNewAttendanceForm, getFormFiles, retrieveFormResponsesHelper, saveFormDataHelper, deleteDriveFile, secondsSince1970, sendPushNotifToMemberList, getUserTimeZone} from "./utils";
import {allCategoriesSet, allMajorsSet, allTagsSet, EMAIL_APP_PASSWORD} from "./constants";
import {FieldValue} from "firebase-admin/firestore";
import {getDownloadURL} from "firebase-admin/storage";
import {google} from "googleapis";
import {onSchedule} from "firebase-functions/scheduler";
import {UserRecord} from "firebase-admin/auth";
import {AuthData} from "firebase-functions/tasks";
import * as nodemailer from "nodemailer";

import qrcode = require("qrcode-generator");
import Mail = require("nodemailer/lib/mailer");

export const makeFolder = onRequest({cors: true, serviceAccount: "gathr-events@gathr-v2-3afca.iam.gserviceaccount.com"}, async (_, res) => {
  const googleAuth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/drive"],
  });

  const drive = google.drive({version: "v3", auth: googleAuth});

  const resp = await drive.files.list({
    fields: "files(id, name, mimeType)",
  });

  const allFiles = resp.data.files || [];

  if (allFiles.length === 0) {
    console.log("No files or folders found.");
  }

  // Separate files and folders
  const files = allFiles.filter((file) => file.mimeType !== "application/vnd.google-apps.folder");

  // Delete all files first
  let c = 0;
  for (const file of files) {
    await drive.files.delete({fileId: file.id ?? ""});
    console.log(`Deleted file: ${file.name}`);
    c += 1;
  }
  res.status(200).send(`Deleted ${c} files`);
});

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

const imageDownloadHelper = async (imageUrl: string, userId: string, igId: string, idx: number): Promise<string> => {
  const response = await fetch(imageUrl);
  if (!response.ok) {
    throw new HttpsError("invalid-argument", "Failed to fetch image from imageUrl");
  }
  const imageBuffer = Buffer.from(await response.arrayBuffer());

  const storagePath = `posts/${userId}/${igId}/${idx}`;
  const bucket = storage.bucket();
  const file = bucket.file(storagePath);
  await file.save(imageBuffer);
  const downloadUrl = await getDownloadURL(file);
  return downloadUrl;
};

// const formatTimeLocal = (date: number, tz: string) => {
//   return new Intl.DateTimeFormat("en-US", {
//     timeZone: tz,
//     hour: "2-digit",
//     minute: "2-digit",
//     hour12: true,
//   }).format(date);
// };

const formatDateLocal = (date: number, tz: string) => {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
};

const sendCreateUpdateDeleteMessage = async (mode: "create" | "update" | "delete", recipients: string[], authObj: AuthData, igUserId: string, docId: string, igName: string, updateMessage: string, title: string, location: string, startDate: number, endDate: number, oldTitle?: string, oldLocation?: string, oldStart?: number, oldEnd?: number): Promise<boolean> => {
  try {
    const tz = getUserTimeZone(authObj);
    /* eslint-disable @typescript-eslint/no-non-null-assertion */
    const msgData: Record<string, string> = mode === "create" ? {
      mode: "respondCreate",
      igUserId: igUserId,
      docId: docId,
      title: title,
      location: location,
      startDate: String(startDate),
      endDate: String(endDate),
    } : mode === "update" ? {
      mode: "respondUpdate",
      igUserId: igUserId,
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
      igUserId: igUserId,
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
        title: `[New Event from ${igName}] ${title} is happening on ${formatDateLocal(startDate, tz)}`,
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
        title: `[Event Update by ${igName}] ${title}`,
        body: changeMsgWithUpdateMsg,
      };
    } else {
      msgNotification = {
        title: `[Event Canceled by ${igName}] ${title}`,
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

const createUpdatePostCommon = async (req: CallableRequest): Promise<{
  igMediaId: string,
  igUserId: string,
  title: string,
  description: string | null,
  imageUrls: string[],
  startDate: number,
  endDate: number,
  location: string,
  tags: string[],
  permalink: string,
  universityDomain: string,
  igName: string,
}> => {
  const authObj = assertLoggedIn(req.auth);
  const universityDomain = getUniversityDomain(authObj);
  assertAllKeys(req.data, ["igId", "title", "description", "imageUrls", "startDate", "endDate", "location", "tags", "permalink"]);

  const igId = String(req.data.igId);
  const title = String(req.data.title);
  const description = req.data.description === null ? null : String(req.data.description);
  const imageUrls = req.data.imageUrls as string[];
  const startDate = Number(req.data.startDate);
  const endDate = Number(req.data.endDate);
  const location = String(req.data.location);
  const tags = req.data.tags as string[];
  const permalink = String(req.data.permalink);

  validateArg(igId, "igId", (arg) => /^\d+$/.test(arg as string));
  validateArg(title, "title", (arg) => (arg as string).length <= 100 && (arg as string).length > 0);
  validateArg(description, "description", (arg) => arg === null || (arg as string).length <= 2500);
  validateArg(imageUrls, "imageUrls", (arg) => {
    if (!Array.isArray(arg)) return false;
    for (const item of arg) {
      if (typeof item !== "string" || item.length > 500) return false;
      const url = new URL(item);
      if (url.protocol !== "https:") return false;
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
    if (typeof arg !== "string" || arg.length > 100) return false;
    const url = new URL(arg);
    if (url.protocol !== "https:") return false;
    return true;
  });

  const {igUserId, igName} = await getIgUserFromAuth(authObj);

  const downloadUrlPromises: Promise<string>[] = [];
  imageUrls.forEach((imageUrl, idx) => {
    downloadUrlPromises.push(imageDownloadHelper(imageUrl, igUserId, igId, idx));
  });
  const downloadUrls = await Promise.all(downloadUrlPromises);

  return {
    igMediaId: igId,
    igUserId: igUserId,
    title,
    description,
    imageUrls: downloadUrls,
    startDate,
    endDate,
    location,
    tags,
    permalink,
    universityDomain,
    igName,
  };
};

export const createPost = onCall({serviceAccount: "gathr-events@gathr-v2-3afca.iam.gserviceaccount.com", secrets: [EMAIL_APP_PASSWORD]}, async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const postPartialData_ = await createUpdatePostCommon(req);
  const {igName, ...postPartialData} = postPartialData_;
  const formId = await provisionNewAttendanceForm(postPartialData.title, req.auth?.token.email ?? "");
  if (!formId) {
    throw new HttpsError("internal", "Failed to create Attendance Form. Please delete this post and try again. If this issue persists, please contact us.");
  }
  const postDoc = await firestore.collection("posts").add({
    ...postPartialData,
    createdAt: FieldValue.serverTimestamp(),
    rsvpCount: 0,
    iCalSequence: 0,
  });
  const doc = await firestore.collection("memberLists").doc(postPartialData.igUserId).get();
  const memberData = doc.data();
  if (memberData === undefined) throw new HttpsError("internal", "Undefined member data");
  const memberList = memberData.memberList;
  await Promise.all([
    firestore.collection("attendances").doc(postDoc.id).create({
      accepted: [],
      declined: [],
      tentative: [],
      notResponded: memberList,
      formId: formId,
      startDateWithEntropy: postPartialData.startDate + Math.random(), // prevent collisions during pagination
      points: 0,
    }),
    sendAttendanceFormMail(authObj, formId, postPartialData.title),
  ]);
  await sendCreateUpdateDeleteMessage("create", memberList, authObj, postPartialData.igUserId, postDoc.id, igName, "", postPartialData.title, postPartialData.location, postPartialData.startDate, postPartialData.endDate);
  return postDoc.id;
});

export const updatePost = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  validateArg(req.data.updateMessage, "updateMessage", (arg) => String(arg).length <= 500);
  const postPartialData_ = await createUpdatePostCommon(req);
  const {igName, ...postPartialData} = postPartialData_;
  const snapshot = await firestore.collection("posts").where("igMediaId", "==", postPartialData.igMediaId).get();
  if (snapshot.docs.length !== 1) {
    throw new HttpsError("invalid-argument", `Inconsistent length ${snapshot.docs.length} found`);
  }
  const doc = snapshot.docs[0];
  const docData = doc.data();
  if (postPartialData.igUserId !== docData.igUserId) {
    throw new HttpsError("permission-denied", "Not allowed to access this ID");
  }
  await doc.ref.update({
    ...postPartialData,
    iCalSequence: FieldValue.increment(1),
  });
  const attendanceDocRef = firestore.collection("attendances").doc(doc.id);
  const attendanceDoc = await attendanceDocRef.get();
  const attendanceData = attendanceDoc.data();
  if (attendanceData === undefined) throw new HttpsError("internal", "Undefined attendance data");
  const allAttendees = [
    ...attendanceData.accepted,
    ...attendanceData.tentative,
    ...attendanceData.declined,
    ...attendanceData.notResponded,
  ];
  await attendanceDocRef.update({
    accepted: [],
    declined: [],
    tentative: [],
    notResponded: allAttendees,
  });
  await sendCreateUpdateDeleteMessage("update", allAttendees, authObj, postPartialData.igUserId, doc.id, igName, String(req.data.updateMessage), postPartialData.title, postPartialData.location, postPartialData.startDate, postPartialData.endDate, docData.title, docData.location, docData.startDate, docData.endDate);
  return doc.id;
});

export const deletePost = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  assertAllKeys(req.data, ["igId"]);
  const igId = String(req.data.igId);
  validateArg(igId, "igId", (arg) => /^\d+$/.test(arg as string));
  validateArg(req.data.updateMessage, "updateMessage", (arg) => String(arg).length <= 500);
  const {igUserId, igName} = await getIgUserFromAuth(authObj);
  const snapshot = await firestore.collection("posts").where("igMediaId", "==", igId).get();
  if (snapshot.docs.length !== 1) {
    throw new HttpsError("invalid-argument", `Inconsistent length ${snapshot.docs.length} found`);
  }
  const doc = snapshot.docs[0];
  const docData = doc.data();
  if (igUserId !== docData.igUserId) {
    throw new HttpsError("permission-denied", "Not allowed to access this ID");
  }
  const attendanceDoc = await firestore.collection("attendances").doc(doc.id).get();
  const attendanceData = attendanceDoc.data();
  if (attendanceData === undefined) throw new HttpsError("internal", "Undefined attendance data");
  const allAttendees = [
    ...attendanceData.accepted,
    ...attendanceData.tentative,
    ...attendanceData.declined,
    ...attendanceData.notResponded,
  ];
  const batch = firestore.batch();
  batch.delete(
    doc.ref,
    {exists: true},
  );
  batch.delete(
    firestore.collection("attendances").doc(doc.id),
    {exists: true},
  );
  await batch.commit();
  await sendCreateUpdateDeleteMessage("delete", allAttendees, authObj, igUserId, doc.id, igName, String(req.data.updateMessage), "", "", 0, 0, docData.title, docData.location, docData.startDate, docData.endDate);
  return true;
});

export const updatePoints = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const points = parseInt(req.data.points);
  validateArg(points, "points", (arg) => !isNaN(arg as number));
  const {igUserId} = await getIgUserFromAuth(authObj);
  const doc = await firestore.collection("posts").doc(req.data.docId).get();
  if (doc.data()?.igUserId !== igUserId) {
    throw new HttpsError("permission-denied", "Not allowed to access this post");
  }
  await firestore.collection("attendances").doc(req.data.docId).update({points});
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
  const {igUserId} = await getIgUserFromAuth(authObj);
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
  await firestore.collection("igProfileMappings").doc(igUserId).update(newData);
});

// ***** REMOVED *****
// no current need to constantly fetch form: might re-add if push notifications needed
// export const saveFormResponsesCron = onSchedule({
//   schedule: "0 * * * *",
//   serviceAccount: "gathr-events@gathr-v2-3afca.iam.gserviceaccount.com",
// }, async () => {
//   const files = await getFormFiles();
//   const BATCH_SIZE = 150;
//   for (let i = 0; i < files.length; i = i + BATCH_SIZE) {
//     const fileBatch = files.slice(i, i + BATCH_SIZE);
//     const formData = await Promise.all(
//       fileBatch.map(async (file) => {
//         const response = await retrieveFormResponsesHelper(file.id);
//         return {id: file.id, response}; // Preserve the id
//       })
//     );
//     await Promise.all(formData.map((formResp) => saveFormDataHelper(formResp.id, formResp.response)));
//     if (i + BATCH_SIZE < files.length) {
//       await new Promise((res) => {
//         setTimeout(res, 65000);
//       }); // avoid rate limit
//     }
//   }
// });

export const saveFormResponsesManual = onCall({serviceAccount: "gathr-events@gathr-v2-3afca.iam.gserviceaccount.com"}, async (req) => {
  assertLoggedIn(req.auth);
  assertAllKeys(req.data, ["formId"]);
  const formId = String(req.data.formId);
  const formResp = await retrieveFormResponsesHelper(formId);
  if (!formResp) {
    throw new HttpsError("internal", "Failed to retrieve form data");
  }
  await saveFormDataHelper(formId, formResp);
});

export const deleteOldFormFiles = onSchedule("0 0 1 */6 *", async () => {
  const files = await getFormFiles();
  const maxFileAge = 365 * 24 * 60 * 60;
  const currentTimestamp = secondsSince1970();
  const BATCH_SIZE = 150;
  const filesToDelete = files.filter((file) =>
    file.id && file.createdTime &&
    Math.floor(new Date(file.createdTime).getTime() / 1000) < currentTimestamp - maxFileAge
  );
  for (let i = 0; i < filesToDelete.length; i += BATCH_SIZE) {
    const batch = filesToDelete.slice(i, i + BATCH_SIZE);
    const deletePromises = batch.map((file) => file.id ? deleteDriveFile(file.id) : Promise.resolve());
    await Promise.allSettled(deletePromises);
    await new Promise((res) => {
      setTimeout(res, 65000);
    }); // avoid rate limit
  }
  console.log("Old forms deleted successfully.");
  const oneYearAgo = new Date();
  oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
  const snapshot = await firestore.collection("formResponses").where("createdAt", "<=", oneYearAgo.getTime()).get();
  const responseDeletePromises = snapshot.docs.map((doc) => doc.ref.delete());
  await Promise.allSettled(responseDeletePromises);
  console.log("Old form responses deleted successfully.");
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
