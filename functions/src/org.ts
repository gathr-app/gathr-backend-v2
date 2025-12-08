import {CallableRequest, HttpsError, onCall, onRequest} from "firebase-functions/https";
import {assertAllKeys, assertLoggedIn, validateArg, firestore, storage, getOrgDetailsFromAuth, getUniversityDomain, auth, sendPushNotifToMemberList, getUserTimeZone, checkIsLicensed, sendPushMessageWithRetry, secondsSince1970} from "./utils";
import {allCategoriesSet, allMajorsSet, allTagsSet, appConstants, PROJECT_ID, SMTP2GO_API_KEY} from "./constants";
import {FieldValue} from "firebase-admin/firestore";
import {getDownloadURL} from "firebase-admin/storage";
import {UserRecord} from "firebase-admin/auth";
import {AuthData} from "firebase-functions/tasks";
import {onSchedule} from "firebase-functions/scheduler";

import qrcode = require("qrcode-generator");
import {onMessagePublished} from "firebase-functions/pubsub";

const sendAttendanceFormMail = async (authObj: AuthData, formId: string, title: string, api_key: string | undefined) => {
  if (!api_key) {
    throw new Error("Undefined SMTP API key");
  }
  const gathrFormUrl = `https://getgathr.app/app/home?formId=${formId}`;
  const qr = qrcode(6, "M"); // code type 6 with medium
  qr.addData(gathrFormUrl);
  qr.make();
  const pngData: string = qr.createDataURL(8, 16).replace("image/gif", "image/png");
  const htmlContent = `
<div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto;">
<img src="${pngData}" alt="QR Code" style="max-width: 100%; height: auto; margin-right: auto; margin-left: auto; display: block;" />
<h2 style="margin-top: 20px;">${title} - Event Successfully Created</h2>
<p>The QR code above can be used to automatically take attendance for your event. It has also been sent as an attachment for your convenience!</p>
<p>
  The attendance QR code also resolves to this link, in case you'd like to generate your own QR with custom styles:<br>
  <a href="${gathrFormUrl}" target="_blank" style="color: #007bff; text-decoration: none;">${gathrFormUrl}</a>
</p>
<p>Attendees who do not have Gathr installed will still be able to sign in using the QR, but will have to enter their name and email manually.</p>
<p>
  You can view this event under the <strong>Create</strong> tab in the Gathr app. <br>
  For a complete overview of attendance across all your events, visit the <strong>Stats</strong> tab.
</p>
</div>
`;
  const emailData = {
    to: [authObj.token.email],
    sender: "events@getgathr.app",
    subject: `${title} - Event Created`,
    html_body: htmlContent,
    attachments: [
      {
        filename: `${title.toLowerCase().replaceAll(" ", "-")}.png`,
        fileblob: pngData.split(",")[1], // Base64 content without the data URL prefix
        mimetype: "image/png",
      },
    ],
  };
  try {
    const response = await fetch("https://api.smtp2go.com/v3/email/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "accept": "application/json",
        "X-Smtp2go-Api-Key": api_key,
      },
      body: JSON.stringify(emailData),
    });
    const result = await response.json();
    if (!response.ok || result.data?.succeeded === 0) {
      throw new Error(`SMTP API error: ${result}`);
    }
  } catch (error) {
    console.error("Failed to send email:", error);
  }
};

export const setLicensedOrgClaimsIfPresent = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const targetOrgId = req.data.targetOrgId as string | undefined;
  const isLicensed = await checkIsLicensed(authObj);
  if (!isLicensed) {
    throw new HttpsError("permission-denied", "This domain is not licensed");
  }
  const user = await auth.getUser(authObj.uid);
  const snapshot = await firestore.collection("licensedOrgOwnerMappings").where("email", "==", authObj.token.email).get();
  let targetIdx: number = 0;
  if (targetIdx !== undefined) {
    targetIdx = snapshot.docs.findIndex((doc) => doc.data().orgId === targetOrgId);
    if (targetIdx === -1) {
      targetIdx = 0;
    }
  }
  const orgData = snapshot.docs[targetIdx]?.data();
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

export const setNonLicensedOrgClaims = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const universityDomain = getUniversityDomain(authObj);
  const tok = String(req.data.tok);
  const igUrl = `https://graph.instagram.com/v22.0/me?fields=user_id,username,name&access_token=${tok}`;
  const response = await fetch(igUrl, {method: "GET"});
  const respJson = await response.json();
  if (respJson.user_id === undefined) {
    throw new Error("Could not find user ID associated with token");
  }
  const igUserId = respJson.user_id as string;
  const mappingCheckSnapshot = await firestore.collection("nonLicensedIgProfileMappings").where("igUserId", "==", igUserId).get();
  if (mappingCheckSnapshot.docs.length === 1) {
    const nonLicensedOrgData = mappingCheckSnapshot.docs[0].data();
    const orgId: string | undefined = nonLicensedOrgData.orgId;
    const universityDomainCheck: string | undefined = nonLicensedOrgData.universityDomain;
    if (!orgId || !universityDomainCheck) {
      throw new Error("Could not find orgId and universityDomain in mapping");
    }
    if (universityDomainCheck !== universityDomain) {
      throw new Error("This org is associated with another domain");
    }
    const user = await auth.getUser(authObj.uid);
    const existingClaims = user.customClaims ?? {};
    const newClaims = {
      ...existingClaims,
      o: orgId,
      ig: tok,
      ie: secondsSince1970() + 15 * 60 * 24 * 24,
    };
    await auth.setCustomUserClaims(authObj.uid, newClaims);
  } else {
    throw new Error(`Invalid count ${mappingCheckSnapshot.docs.length} received for nonLicensedIgProfileMappings check`);
  }
});

export const sendMail = onCall({secrets: [SMTP2GO_API_KEY]}, async (req) => {
  if (!process.env.SMTP2GO_API_KEY) {
    throw new Error("Undefined SMTP API key");
  }
  const authObj = assertLoggedIn(req.auth);
  let emailData;
  if (req.data.mode === "attendance") {
    emailData = {
      to: [authObj.token.email],
      sender: "events@getgathr.app",
      subject: `${req.data.title} - Attendance`,
      text_body: "Attendance data for this event is attached as a CSV file.",
      attachments: [
        {
          filename: `${req.data.title.toLowerCase().replaceAll(" ", "-")}.csv`,
          fileblob: Buffer.from("\uFEFF" + req.data.csvContent).toString("base64"),
          mimetype: "text/csv; charset=utf-8",
        },
      ],
    };
  } else {
    return;
  }
  const response = await fetch("https://api.smtp2go.com/v3/email/send", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "accept": "application/json",
      "X-Smtp2go-Api-Key": process.env.SMTP2GO_API_KEY,
    },
    body: JSON.stringify(emailData),
  });
  const result = await response.json();
  if (!response.ok || result.data?.succeeded === 0) {
    throw new Error(`SMTP API error: ${result}`);
  }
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

const sendCreateUpdateDeleteMessage = async (mode: "create" | "update" | "delete", recipients: string[], authObj: AuthData, docId: string, orgId: string, updateMessage: string, title: string, location: string, startDate: number, endDate: number, oldTitle?: string, oldLocation?: string, oldStart?: number, oldEnd?: number): Promise<void> => {
  const doc = await firestore.collection("profileMappings").doc(orgId).get();
  const orgName = doc.data()?.shortName as string | undefined;
  if (orgName === undefined) {
    throw new Error("Organization name not found");
  }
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
      notification: {
        sound: "default",
      },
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
};

interface PostPartialData {
  mediaId: string,
  orgId: string,
  title: string,
  description: string | null,
  mediaUrls: { url: string, thumbUrl: string, width: number, height: number, type: "image" | "video", storageIdx: number }[],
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
  const mediaFileNames = req.data.mediaFileNames as { name: string, width: number, height: number, ignoreFileMove: boolean }[];
  const startDate = Number(req.data.startDate);
  const endDate = Number(req.data.endDate);
  const location = String(req.data.location);
  const tags = req.data.tags as string[];
  const permalink = String(req.data.permalink);
  validateArg(title, "title", (arg) => (arg as string).length <= 100 && (arg as string).length > 0);
  validateArg(description, "description", (arg) => arg === null || (arg as string).length <= 2500);
  validateArg(mediaFileNames, "mediaFileNames", (arg) => {
    if (!Array.isArray(arg)) return false;
    if (arg.length > appConstants.MAX_MEDIA_PER_POST) return false;
    if (arg.length === 0) return false;
    for (const item of arg) {
      if (typeof item.name !== "string") return false;
      if (!(/^(image|video)_([0-9]|1[0-9]|20)$/.test(item.name))) return false;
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

  const bucket = storage.bucket();
  const newFileUrlsAfterMoving = mediaFileNames.map(async (mediaFileName) => {
    const [mediaType, storageIdx] = mediaFileName.name.split("_") as ["image" | "video", string];
    const oldPath = `temppost/${orgId}/${mediaFileName.name}`;
    const oldThumbPath = `temppost/${orgId}/thumb_${mediaFileName.name}`;
    const newPath = `posts/${orgId}/${mediaId}/${mediaFileName.name}`;
    const newThumbPath = `posts/${orgId}/${mediaId}/thumb_${mediaFileName.name}`;
    const oldFile = bucket.file(oldPath);
    const oldThumbFile = bucket.file(oldThumbPath);
    let exists1: boolean; let exists2: boolean;
    if (!mediaFileName.ignoreFileMove) {
      [[exists1], [exists2]] = await Promise.all([
        oldFile.exists(),
        mediaType === "video" ? oldThumbFile.exists() : Promise.resolve([true]),
      ]);
      if (!exists1 || !exists2) {
        throw new HttpsError("invalid-argument", `Source file ${mediaFileName.name} does not exist: [${exists1}, ${exists2}]`);
      }
      await Promise.all([
        oldFile.copy(newPath),
        mediaType === "video" ? oldThumbFile.copy(newThumbPath) : Promise.resolve(),
      ]);
    }
    const newFile = bucket.file(newPath);
    const newThumbFile = bucket.file(newThumbPath);
    [[exists1], [exists2]] = await Promise.all([
      newFile.exists(),
      mediaType === "video" ? newThumbFile.exists() : Promise.resolve([true]),
    ]);
    if (!exists1 || !exists2) {
      throw new HttpsError("invalid-argument", `Destination file ${mediaFileName.name} does not exist: [${exists1}, ${exists2}]`);
    }
    const mediaUrl = await getDownloadURL(newFile);
    const thumbUrl = mediaType === "video" ? await getDownloadURL(newThumbFile) : mediaUrl;
    return {
      url: mediaUrl,
      width: mediaFileName.width,
      height: mediaFileName.height,
      type: mediaType,
      thumbUrl: thumbUrl,
      storageIdx: Number(storageIdx),
    };
  });
  const postPrefix = `posts/${orgId}/${mediaId}/`;
  const fileCleanUpPromises = bucket.getFiles({
    prefix: postPrefix,
  }).then(([files_]) => {
    const files = files_.filter((f) => !f.name.endsWith("/"));
    const desiredImageVideoFiles = mediaFileNames.map((mediaFile) => mediaFile.name);
    const thumbFiles = desiredImageVideoFiles.filter((f) => f.startsWith("video_")).map((f) => `thumb_${f}`);
    const desiredFiles = [...desiredImageVideoFiles, ...thumbFiles];
    const unwantedFiles = files.filter((file) => !desiredFiles.includes(file.name.substring(postPrefix.length)));
    return Promise.all(unwantedFiles.map((file) => file.delete()));
  });
  const [mediaUrls] = await Promise.all([
    Promise.all(newFileUrlsAfterMoving),
    fileCleanUpPromises,
  ]);
  return {
    mediaId: mediaId,
    mediaUrls: mediaUrls,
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
};

export const createPost = onCall({secrets: [SMTP2GO_API_KEY]}, async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const postPartialData = await createUpdatePostCommon(req);
  const formId = crypto.randomUUID();
  const postDoc = await firestore.collection("posts").add({
    ...postPartialData,
    createdAt: FieldValue.serverTimestamp(),
    rsvpCount: 0,
    updateCount: 0,
    expired: 0,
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
    universityDomain: getUniversityDomain(authObj),
    formId: formId,
  });
  await Promise.all([
    batch.commit(),
    sendAttendanceFormMail(authObj, formId, postPartialData.title, process.env.SMTP2GO_API_KEY),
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
  const locationTimeNotChanged = docData.startDate === postPartialData.startDate && docData.endDate === postPartialData.endDate && docData.location === postPartialData.location;
  if (locationTimeNotChanged) {
    await doc.ref.update(postPartialData as Record<string, any>);
  } else {
    await doc.ref.update({
      ...postPartialData,
      updateCount: FieldValue.increment(1),
      expired: postPartialData.endDate < Date.now() ? 1 : 0,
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
      startDateWithEntropy: postPartialData.startDate + Math.random(),
    });
    await sendCreateUpdateDeleteMessage("update", allAttendees, authObj, doc.id, postPartialData.orgId, String(req.data.updateMessage), postPartialData.title, postPartialData.location, postPartialData.startDate, postPartialData.endDate, docData.title, docData.location, docData.startDate, docData.endDate);
  }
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
  const attendanceFormConfigSnapshot = await firestore.collection("attendanceFormConfigs").where("formId", "==", rsvpData.formId).get();
  if (attendanceFormConfigSnapshot.docs.length !== 1) {
    throw new Error(`Received invalid length ${attendanceFormConfigSnapshot.docs.length} for attendance form config snapshot`);
  }
  const attendanceFormResponseSnapshot = await firestore.collection("attendanceFormResponses").where("formId", "==", rsvpData.formId).get();
  const batch = firestore.batch();
  batch.delete(
    doc.ref,
    {exists: true},
  );
  batch.delete(
    firestore.collection("rsvps").doc(doc.id),
    {exists: true},
  );
  batch.delete(attendanceFormConfigSnapshot.docs[0].ref);
  attendanceFormResponseSnapshot.docs.forEach((doc) => {
    batch.delete(doc.ref);
  });
  // we do the following 3 steps sequentially as a failure in parallel can cause problems
  await storage.bucket().getFiles({
    prefix: `posts/${orgId}/${mediaId}/`,
  }).then(([files]) => {
    return Promise.all(files.filter((f) => !f.name.endsWith("/")).map((f) => f.delete()));
  });
  await batch.commit();
  await sendCreateUpdateDeleteMessage("delete", allAttendees, authObj, doc.id, orgId, String(req.data.updateMessage), "", "", 0, 0, docData.title, docData.location, docData.startDate, docData.endDate);
  return true;
});

export const sendGenericPushMessage = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const {orgId} = await getOrgDetailsFromAuth(authObj);
  const message = String(req.data.message);
  const docId = String(req.data.docId);
  validateArg(message, "updateMessage", (arg) => (arg as string).length <= 500);

  const postDoc = await firestore.collection("posts").doc(docId).get();
  const postDocData = postDoc.data();
  if (postDocData === undefined) {
    throw new HttpsError("invalid-argument", "Org ID does not exist");
  }
  if (orgId !== postDocData.orgId) {
    throw new HttpsError("permission-denied", "Not allowed to access this ID");
  }
  const orgDoc = await firestore.collection("profileMappings").doc(orgId).get();
  const orgName = orgDoc.data()?.shortName as string | undefined;
  if (orgName === undefined) {
    throw new Error("Organization name not found");
  }
  const rsvpDoc = await firestore.collection("rsvps").doc(postDoc.id).get();
  const rsvpData = rsvpDoc.data();
  if (rsvpData === undefined) throw new Error("Undefined rsvp data");
  const allAttendees = [
    ...rsvpData.accepted,
    ...rsvpData.tentative,
    ...rsvpData.declined,
    ...rsvpData.notResponded,
  ];
  await sendPushNotifToMemberList(allAttendees, {
    notification: {
      title: `[Message from ${orgName}] ${postDocData.title}`,
      body: message,
    },
    data: {
      mode: "respondGenericUpdate",
      docId: docId,
    },
    android: {
      notification: {
        sound: "default",
      },
    },
    apns: {
      payload: {
        aps: {
          sound: "default",
        },
      },
    },
  });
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
  const fullName = req.data.fullName as string | undefined;
  const shortName = req.data.shortName as string | undefined;
  const bio = req.data.bio as string | undefined;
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
  validateArg(fullName, "fullName", (arg) => {
    if (arg === undefined) return true;
    if (typeof arg === "string" && arg.length <= 50) return true;
    return false;
  });
  validateArg(shortName, "shortName", (arg) => {
    if (arg === undefined) return true;
    if (typeof arg === "string" && arg.length <= 30) return true;
    return false;
  });
  validateArg(bio, "bio", (arg) => {
    if (arg === undefined) return true;
    if (typeof arg === "string" && arg.length <= 200) return true;
    return false;
  });
  const {orgId} = await getOrgDetailsFromAuth(authObj);
  const newProfileMappingData: { [key: string]: string | string[] } = {};
  const newAllOrgData: { [key: string]: string | string[] } = {};
  if (majors !== undefined) {
    newProfileMappingData.majors = majors;
  }
  if (tags !== undefined) {
    newProfileMappingData.tags = tags;
  }
  if (fullName !== undefined) {
    newProfileMappingData.fullName = fullName;
    newAllOrgData[`${orgId}.fullName`] = fullName;
  }
  if (shortName !== undefined) {
    newProfileMappingData.shortName = shortName;
    newAllOrgData[`${orgId}.shortName`] = shortName;
  }
  if (bio !== undefined) {
    newProfileMappingData.bio = bio;
    newAllOrgData[`${orgId}.bio`] = bio;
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
  if (Object.keys(newProfileMappingData).length === 0) return;
  const batch = firestore.batch();
  batch.update(
    firestore.collection("profileMappings").doc(orgId),
    newProfileMappingData,
  );
  if (Object.keys(newAllOrgData).length > 0) {
    batch.update(
      firestore.collection("allOrgs").doc("ufl.edu"),
      newAllOrgData,
    );
    batch.update(
      firestore.collection("allOrgsUpdates").doc("ufl.edu"),
      {update: Date.now()},
    );
  }
  await batch.commit();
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

export const handlePushNotifJob = onMessagePublished("push-notif-queue", async (event) => {
  const messagePayload = event.data.message.json;
  await sendPushMessageWithRetry(messagePayload);
});

export const checkin = onRequest({cors: PROJECT_ID === "gathr-v2-test" ? true : "https://getgathr.app"}, async (req, res) => {
  const formId = String(req.body.formId);
  const additionalData = req.body.additionalData;
  const name = String(req.body.name);
  const email = String(req.body.email);
  validateArg(additionalData, "additionalData", (arg) => typeof arg === "object" && arg !== null && !Array.isArray(arg));
  const configSnapshot = await firestore.collection("attendanceFormConfigs").where("formId", "==", formId).get();
  if (configSnapshot.docs.length !== 1) {
    throw new Error(`Invalid length ${configSnapshot.docs.length} for form configs.`);
  }
  const formDocData = configSnapshot.docs[0].data();
  if (!email.endsWith(`@${formDocData.universityDomain}`)) {
    throw new Error("Invalid university domain");
  }
  const responseSnapshot = await firestore.collection("attendanceFormResponses").where("formId", "==", formId).where("email", "==", email).get();
  if (!responseSnapshot.empty) {
    res.send(false);
    return;
  }
  await firestore.collection("attendanceFormResponses").add({
    name, email, additionalData, formId,
    createdAt: FieldValue.serverTimestamp(),
  });
  res.send(true);
});

export const expirePosts = onSchedule("0 */12 * * *", async () => {
  const snapshot = await firestore.collection("posts").where("expired", "==", 0).where("endDate", "<", Date.now()).get();
  const promises = snapshot.docs.map(async (doc) => doc.ref.update({expired: 1}));
  await Promise.all(promises);
});
