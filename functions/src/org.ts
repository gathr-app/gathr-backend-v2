import {CallableRequest, HttpsError, onCall, onRequest} from "firebase-functions/https";
import {assertAllKeys, assertLoggedIn, validateArg, firestore, storage, getOrgDetailsFromAuth, getUniversityDomain, auth, sendPushNotifToMemberList, getUserTimeZone, checkIsLicensed, sendPushMessageWithRetry, secondsSince1970, cloudTasksClient} from "./utils";
import {allCategoriesSet, allMajorsSet, allTagsSet, appConstants, CLOUD_TASKS_KEY, PROJECT_ID, PROJECT_LOCATION, SMTP2GO_API_KEY} from "./constants";
import {FieldValue} from "firebase-admin/firestore";
import {getDownloadURL} from "firebase-admin/storage";
import {UserRecord} from "firebase-admin/auth";
import {AuthData} from "firebase-functions/tasks";
import {z} from "zod";


import qrcode = require("qrcode-generator");
import {onMessagePublished} from "firebase-functions/pubsub";

const sendAttendanceFormMail = async (authObj: AuthData, postId: string, title: string, occurrences: GathrPostOccurrence[], api_key: string | undefined, mode: "create" | "update" = "create") => {
  if (!api_key) {
    throw new Error("Undefined SMTP API key");
  }
  const tz = getUserTimeZone(authObj);
  const cleanedTitle = title.toLowerCase().replaceAll(" ", "-");
  const qrSections: string[] = [];
  const attachments: { filename: string; fileblob: string; mimetype: string }[] = [];
  occurrences.forEach((occ) => {
    const gathrFormUrl = `https://getgathr.app/app/home?postId=${postId}&occurrenceId=${occ.occurrenceId}`;
    const qr = qrcode(6, "M"); // code type 6 with medium
    qr.addData(gathrFormUrl);
    qr.make();
    const gifData: string = qr.createDataURL(8, 16);
    const dateLabel = formatDateLocal(occ.startDate, tz);
    const fileSuffix = new Date(occ.startDate).toISOString().slice(0, 16).replace(":", "");
    attachments.push({
      filename: `${cleanedTitle}-${fileSuffix}.gif`,
      fileblob: gifData.split(",")[1], // Base64 content without the data URL prefix
      mimetype: "image/gif",
    });
    qrSections.push(`
      <div style="text-align: center; margin-bottom: 24px;">
        <img src="${gifData}" alt="QR Code for ${dateLabel}" style="max-width: 100%; height: auto; display: block; margin: 0 auto;" />
        <p style="margin-top: 8px; font-weight: bold; color: #333;">${dateLabel}${occ.location ? ` - ${occ.location}` : ""}</p>
      </div>
    `);
  });
  const multiple = occurrences.length > 1;
  const subject = mode === "create" ? `${title} - Event Created` : `${title} - New Occurrence${multiple ? "s" : ""} Added`;
  const heading = mode === "create" ? `${title} - Event Successfully Created` : `${title} - New Occurrence${multiple ? "s" : ""} Added`;
  const htmlContent = `
<div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto;">
${qrSections.join("")}
<h2 style="margin-top: 20px;">${heading}</h2>
<p>The QR code${multiple ? "s" : ""} above can be used to automatically take attendance for your event${multiple ? "s. They have" : ". It has"} also been sent as attachments for your convenience!</p>
  <p>
  ${multiple ? "Each attendance QR code resolves to the following links respectively, in case you'd like to generate your own QR with custom styles." : "The attendance QR code also resolves to this link, in case you'd like to generate your own QR with custom styles:"}<br>
  ${multiple ? occurrences.map((occ) => {
    const url = `https://getgathr.app/app/home?postId=${postId}&occurrenceId=${occ.occurrenceId}`;
    const label = `${formatDateLocal(occ.startDate, tz)}${occ.location ? ` - ${occ.location}` : ""}`;
    return `<strong>${label}:</strong><br><a href="${url}" target="_blank" style="color: #007bff; text-decoration: none;">${url}</a><br>`;
  }).join("") : (() => {
    const url = `https://getgathr.app/app/home?postId=${postId}&occurrenceId=${occurrences[0].occurrenceId}`;
    return `<a href="${url}" target="_blank" style="color: #007bff; text-decoration: none;">${url}</a>`;
  })()}
</p>
<p>Attendees who do not have Gathr installed will still be able to sign in via QR, but will have to enter their name and email manually.</p>
<p>
  You can view this event under the <strong>Create</strong> tab in the Gathr app. <br>
  For a complete overview of attendance across all your events, visit the <strong>Stats</strong> tab.
</p>
</div>
`;
  const emailData = {
    to: [authObj.token.email],
    sender: "events@getgathr.app",
    subject: subject,
    html_body: htmlContent,
    attachments,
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
      text_body: "Attendance data is attached as a CSV file.",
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

const sendCreateUpdateDeleteMessage = async (mode: "Create" | "Update" | "Delete", recipients: string[], authObj: AuthData, docId: string, orgFullName: string, updateMessage: string, newTitle: string, oldTitle: string, occurrenceDiff: OccurrenceDiff, rootOccurrenceDiff?: OccurrenceDiff): Promise<void> => {
  const tz = getUserTimeZone(authObj);
  const msgData: Record<string, string> = {
    mode: `post${mode}`,
    diff: JSON.stringify(occurrenceDiff),
    docId: docId,
    title: newTitle,
    oldTitle: oldTitle,
  };
  let msgNotification;
  if (mode === "Create") {
    msgNotification = {
      title: `[New Event from ${orgFullName}] ${newTitle} is happening on ${formatDateLocal(occurrenceDiff[0].startDate, tz)}`,
      body: "Click to RSVP!",
    };
  } else if (mode === "Update") {
    if (rootOccurrenceDiff === undefined) {
      let modifyMethod: "added" | "removed" | "changed";
      if (occurrenceDiff.every((o) => o.method === "ADD")) {
        modifyMethod = "added";
      } else if (occurrenceDiff.every((o) => o.method === "REMOVE")) {
        modifyMethod = "removed";
      } else {
        modifyMethod = "changed";
      }
      msgNotification = {
        title: `[Event Update by ${orgFullName}] ${newTitle}`,
        body: updateMessage === "" ? `Future occurrences were ${modifyMethod}. Click to view.` : updateMessage,
      };
    } else {
      const newStart = rootOccurrenceDiff[0].startDate;
      const oldStart = rootOccurrenceDiff[1].startDate;
      const newEnd = rootOccurrenceDiff[0].endDate;
      const oldEnd = rootOccurrenceDiff[1].endDate;
      const newLoc = rootOccurrenceDiff[0].location;
      const oldLoc = rootOccurrenceDiff[1].location;
      const timeChange =
        newStart === oldStart && newEnd === oldEnd ? null :
          newStart === oldStart ? "Event duration changed" :
            `Rescheduled to ${formatDateLocal(newStart, tz)}`;
      const locationChange = newLoc === oldLoc ? null : newLoc;
      const changeMsg =
        timeChange === null && locationChange === null ? "" : // frontend should not allow this
          timeChange === null ? `Location changed to ${locationChange}. Please click to RSVP again.` :
            locationChange === null ? `${timeChange}. Please click to RSVP again.` :
              `${timeChange} and location changed to ${locationChange}. Please click to RSVP again.`;
      const changeMsgWithUpdateMsg = updateMessage === "" ? changeMsg : updateMessage;
      msgNotification = {
        title: `[Event Update by ${orgFullName}] ${newTitle}`,
        body: changeMsgWithUpdateMsg,
      };
    }
  } else {
    msgNotification = {
      title: `[Event Canceled by ${orgFullName}] ${oldTitle}`,
      body: updateMessage === "" ? "The event has been removed from your calendar." : updateMessage,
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

interface GathrPostOccurrence {
  occurrenceId: number;
  startDate: number;
  endDate: number;
  location: string;
}

interface PostPartialData {
  mediaId: string;
  orgId: string;
  title: string;
  description: string | null;
  mediaUrls: { url: string; thumbUrl: string; width: number; height: number; type: "image" | "video"; storageIdx: number }[];
  startDate: number;
  endDate: number;
  location: string;
  occurrences: GathrPostOccurrence[]
  tags: string[];
  permalink: string;
  universityDomain: string;
}

type OccurrenceDiff = { method: "ADD" | "REMOVE"; location: string; startDate: number; endDate: number; }[];

const createUpdatePostCommon = async (req: CallableRequest, allowPastOccurrences: boolean): Promise<PostPartialData> => {
  const authObj = assertLoggedIn(req.auth);
  const universityDomain = getUniversityDomain(authObj);
  const mediaId = z.string().parse(req.data.mediaId);
  const title = z.string().min(1, "Title cannot be empty").max(100, "Title is too long").parse(req.data.title);
  const description = z.string().max(2500, "Description is too long").nullable().parse(req.data.description);
  const mediaFileNames = (
    z.array(
      z.object({
        name: z
          .string()
          .regex(/^(image|video)_([0-9]|1[0-9]|20)$/, {
            message: "Invalid media file name",
          }),
        width: z.number(),
        height: z.number(),
        ignoreFileMove: z.boolean(),
      })
    )
      .min(1, "At least one media file is required")
      .max(appConstants.MAX_MEDIA_PER_POST, "Too many media files")
      .parse(req.data.mediaFileNames)
  );
  const occurrences: GathrPostOccurrence[] = z.array(
    z.object({
      occurrenceId: z.number(),
      startDate: z.number(),
      endDate: z.number(),
      location: z.string().min(1).max(200),
    }).refine((o) => o.startDate < o.endDate)
  ).min(1).refine((arr) => {
    let dateCheck = allowPastOccurrences ? 0 : Date.now() - 5 * 60 * 1000;
    let occCheck = -1;
    for (const item of arr) {
      if (item.startDate < dateCheck) return false;
      const delta = (item.endDate - item.startDate) / (1000 * 60);
      if (delta > 60 * 24 || delta < 15) return false;
      if (item.occurrenceId <= occCheck) return false;
      dateCheck = item.endDate;
      occCheck = item.occurrenceId;
    }
    return true;
  }).parse(
    req.data.occurrences === undefined ?
      [{occurrenceId: 0, startDate: req.data.startDate, endDate: req.data.endDate, location: req.data.location}] :
      req.data.occurrences
  );
  const now = Date.now();
  const upcomingOcc = occurrences.find((o) => o.startDate > now);
  const {startDate, endDate, location} = upcomingOcc === undefined ? occurrences[occurrences.length - 1] : upcomingOcc;
  const tags = (
    z.array(z.string())
      .max(5, "Too many tags")
      .refine(
        (tags) => tags.every((tag) => allTagsSet.has(tag)),
        {message: "One or more tags are invalid"}
      )
      .parse(req.data.tags)
  );
  const permalink = (
    z.union([
      z.literal("manual"),
      z.string()
        .max(100, "Permalink is too long")
        .refine((val) => {
          try {
            const url = new URL(val);
            return url.protocol === "https:";
          } catch {
            return false;
          }
        }, {message: "Permalink must be a valid https URL"}),
    ])
      .parse(req.data.permalink)
  );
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
    occurrences,
    tags,
    permalink,
    universityDomain,
  };
};

const createCloudTask = (secret: string, queue: string, handler: string, executeDate: number, body: object) => {
  const MAX_SCHEDULE_DATE = Date.now() + 30 * 24 * 60 * 60 * 1000;
  const parent = cloudTasksClient.queuePath(PROJECT_ID, PROJECT_LOCATION, queue);
  const task = {
    httpRequest: {
      httpMethod: "POST" as const,
      url: `https://${PROJECT_LOCATION}-${PROJECT_ID}.cloudfunctions.net/${handler}`,
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": secret,
      },
      body: Buffer.from(
        JSON.stringify({...body, executeDate})
      ).toString("base64"),
    },
    scheduleTime: {
      seconds: Math.floor(Math.min(MAX_SCHEDULE_DATE, executeDate) / 1000),
    },
  };
  return cloudTasksClient.createTask({parent, task});
};

export const createPost = onCall({secrets: [SMTP2GO_API_KEY, CLOUD_TASKS_KEY]}, async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const postPartialData = await createUpdatePostCommon(req, false);
  const [memberDoc, orgDoc] = await Promise.all([
    firestore.collection("memberLists").doc(postPartialData.orgId).get(),
    firestore.collection("profileMappings").doc(postPartialData.orgId).get(),
  ]);
  const memberList = z.array(z.string()).parse(memberDoc.get("memberList"));
  const batch = firestore.batch();
  const postDoc = firestore.collection("posts").doc();
  batch.create(postDoc, {
    ...postPartialData,
    createdAt: FieldValue.serverTimestamp(),
    updateCount: 0,
    expired: 0,
  });
  const now = Date.now();
  for (const email of memberList) {
    for (const {occurrenceId, startDate} of postPartialData.occurrences) {
      const mappingData = {
        by: email,
        on: postDoc.id,
        at: now,
        startDate: startDate,
        isFresh: false,
        status: "notResponded",
        occurrenceId: occurrenceId,
      };
      batch.create(
        firestore.collection("rsvpMappings").doc(`${postDoc.id}_${occurrenceId}_${email}`),
        mappingData,
      );
    }
  }
  const sendMailPromise = PROJECT_ID === "gathr-v2-test" ? Promise.resolve() : sendAttendanceFormMail(authObj, postDoc.id, postPartialData.title, postPartialData.occurrences, process.env.SMTP2GO_API_KEY);
  const occurrenceDiff = postPartialData.occurrences.map((o) => ({method: "ADD" as const, location: o.location, startDate: o.startDate, endDate: o.endDate}));
  await batch.commit();
  await Promise.all([
    sendCreateUpdateDeleteMessage("Create", memberList, authObj, postDoc.id, orgDoc.get("fullName"), "", postPartialData.title, "", occurrenceDiff),
    sendMailPromise,
    createCloudTask(process.env.CLOUD_TASKS_KEY!, "advancePostOccurrenceQueue", "advancePostOccurrence", postPartialData.endDate, {postId: postDoc.id}),
  ]);
  return {
    docId: postDoc.id,
    mediaUrls: postPartialData.mediaUrls,
  };
});

export const updatePost = onCall({secrets: [CLOUD_TASKS_KEY, SMTP2GO_API_KEY]}, async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const updateMessage = z.string().max(500).parse(req.data.updateMessage);
  const postPartialData = await createUpdatePostCommon(req, true);
  const snapshot = await firestore.collection("posts").where("mediaId", "==", postPartialData.mediaId).get();
  if (snapshot.docs.length !== 1) {
    throw new Error(`Inconsistent length ${snapshot.docs.length} found`);
  }
  const postDoc = snapshot.docs[0];
  const oldPostData = postDoc.data();
  if (postPartialData.orgId !== oldPostData.orgId) {
    throw new Error("Not allowed to access this ID");
  }
  const oldOccurrences: Record<number, GathrPostOccurrence> = {};
  oldPostData.occurrences.forEach((o: GathrPostOccurrence) => {
    oldOccurrences[o.occurrenceId] = o;
  });
  const newOccurrences: Record<number, GathrPostOccurrence> = {};
  postPartialData.occurrences.forEach((o) => {
    newOccurrences[o.occurrenceId] = o;
  });
  const occurrenceDiff: OccurrenceDiff = [];
  const changedOccurrences: Record<number, ["ADD" | "REMOVE" | "CHANGE", number]> = {};
  const newTitle = postPartialData.title;
  const oldTitle = oldPostData.title as string;
  const newLocation = postPartialData.location;
  const oldLocation = oldPostData.location as string;
  const newStartDate = postPartialData.startDate;
  const oldStartDate = oldPostData.startDate as number;
  const newEndDate = postPartialData.endDate;
  const oldEndDate = oldPostData.endDate as number;
  const rootEventIsSame = oldStartDate === newStartDate && oldEndDate === newEndDate && oldLocation === newLocation;
  const rootOccurrenceDiff: OccurrenceDiff | undefined = rootEventIsSame ? undefined : [
    {method: "ADD", startDate: newStartDate, endDate: newEndDate, location: newLocation},
    {method: "REMOVE", startDate: oldStartDate, endDate: oldEndDate, location: oldLocation},
  ];
  Object.keys({...oldOccurrences, ...newOccurrences}).forEach((_occurrenceId) => {
    const occurrenceId = Number(_occurrenceId);
    const newOcc = newOccurrences[occurrenceId];
    const oldOcc = oldOccurrences[occurrenceId];
    if (oldOcc === undefined) {
      if (newOcc === undefined) {
        throw new Error("Invariant: both occurrences are undefined");
      } else {
        occurrenceDiff.push({method: "ADD", startDate: newOcc.startDate, endDate: newOcc.endDate, location: newOcc.location});
        changedOccurrences[occurrenceId] = ["ADD", newOcc.startDate];
      }
    } else {
      if (newOcc === undefined) {
        occurrenceDiff.push({method: "REMOVE", startDate: oldOcc.startDate, endDate: oldOcc.endDate, location: oldOcc.location});
        changedOccurrences[occurrenceId] = ["REMOVE", 0];
      } else if (!(oldOcc.startDate === newOcc.startDate && oldOcc.endDate === newOcc.endDate && oldOcc.location === newOcc.location)) {
        occurrenceDiff.push({method: "ADD", startDate: newOcc.startDate, endDate: newOcc.endDate, location: newOcc.location});
        occurrenceDiff.push({method: "REMOVE", startDate: oldOcc.startDate, endDate: oldOcc.endDate, location: oldOcc.location});
        changedOccurrences[occurrenceId] = ["CHANGE", newOcc.startDate];
      }
    }
  });
  if (occurrenceDiff.length === 0) {
    await postDoc.ref.update(postPartialData as Record<string, any>);
  } else {
    const batch = firestore.batch();
    batch.update(postDoc.ref, {
      ...postPartialData,
      updateCount: FieldValue.increment(1),
      expired: postPartialData.endDate < Date.now() ? 1 : 0,
    });
    const [rsvpMappingSnap, orgDoc, attendanceSnap] = await Promise.all([
      firestore.collection("rsvpMappings").where("on", "==", postDoc.id).get(),
      firestore.collection("profileMappings").doc(postPartialData.orgId).get(),
      firestore.collection("attendanceMappings").where("on", "==", postDoc.id).get(),
    ]);
    const recipients = new Set<string>();
    const now = Date.now();
    rsvpMappingSnap.forEach((d) => {
      const occurrenceId = z.number().parse(d.get("occurrenceId"));
      const changedOccItem = changedOccurrences[occurrenceId];
      if (changedOccItem === undefined) return; // occurrence unchanged
      const recipient = z.string().parse(d.get("by"));
      if (changedOccItem[0] === "CHANGE") {
        batch.update(d.ref, {
          startDate: changedOccItem[1],
          isFresh: false,
          status: "notResponded",
        });
        recipients.add(recipient);
      } else if (changedOccItem[0] === "REMOVE") {
        batch.delete(d.ref, {exists: true});
        recipients.add(recipient);
      }
    });
    const invitees = new Set<string>();
    rsvpMappingSnap.forEach((d) => invitees.add(z.string().parse(d.get("by"))));
    Object.entries(changedOccurrences).forEach(([occIdStr, [method, startDate]]) => {
      if (method !== "ADD") return;
      const occurrenceId = Number(occIdStr);
      invitees.forEach((invitee) => {
        batch.create(
          firestore.collection("rsvpMappings").doc(`${postDoc.id}_${occurrenceId}_${invitee}`),
          {
            by: invitee,
            on: postDoc.id,
            at: now,
            startDate: startDate,
            isFresh: false,
            status: "notResponded",
            occurrenceId: occurrenceId,
          }
        );
        recipients.add(invitee);
      });
    });
    const removedOccurrenceIds = new Set<number>();
    Object.entries(changedOccurrences).forEach(([occIdStr, [method]]) => {
      if (method === "REMOVE") removedOccurrenceIds.add(Number(occIdStr));
    });
    attendanceSnap.forEach((d) => {
      const occurrenceId = z.number().parse(d.get("occurrenceId"));
      if (removedOccurrenceIds.has(occurrenceId)) {
        batch.delete(d.ref, {exists: true});
      }
    });
    const addedOccurrences = postPartialData.occurrences.filter(
      (o) => changedOccurrences[o.occurrenceId]?.[0] === "ADD"
    );
    const sendMailPromise = addedOccurrences.length === 0 || PROJECT_ID === "gathr-v2-test" ?
      Promise.resolve() :
      sendAttendanceFormMail(authObj, postDoc.id, postPartialData.title, addedOccurrences, process.env.SMTP2GO_API_KEY, "update");
    await batch.commit();
    await Promise.all([
      sendCreateUpdateDeleteMessage("Update", Array.from(recipients), authObj, postDoc.id, orgDoc.get("fullName"), updateMessage, newTitle, oldTitle, occurrenceDiff, rootOccurrenceDiff),
      sendMailPromise,
      createCloudTask(process.env.CLOUD_TASKS_KEY!, "advancePostOccurrenceQueue", "advancePostOccurrence", postPartialData.endDate, {postId: postDoc.id}),
    ]);
  }
  return {
    docId: postDoc.id,
    mediaUrls: postPartialData.mediaUrls ?? oldPostData.mediaUrls,
  };
});

export const deletePost = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const updateMessage = z.string().max(500).parse(req.data.updateMessage);
  const mediaId = z.string().parse(req.data.mediaId);
  const {orgId} = await getOrgDetailsFromAuth(authObj);
  const postSnap = await firestore.collection("posts").where("mediaId", "==", mediaId).get();
  if (postSnap.docs.length !== 1) {
    throw new HttpsError("invalid-argument", `Inconsistent length ${postSnap.docs.length} found`);
  }
  const postDoc = postSnap.docs[0];
  const oldPostData = postDoc.data();
  if (orgId !== oldPostData.orgId) {
    throw new HttpsError("permission-denied", "Not allowed to access this ID");
  }
  const [attendanceSnap, rsvpSnap, profileDoc] = await Promise.all([
    firestore.collection("attendanceMappings").where("on", "==", postDoc.id).get(),
    firestore.collection("rsvpMappings").where("on", "==", postDoc.id).get(),
    firestore.collection("profileMappings").doc(oldPostData.orgId).get(),
  ]);
  const batch = firestore.batch();
  batch.delete(
    postDoc.ref,
    {exists: true},
  );
  attendanceSnap.docs.forEach((doc) => {
    batch.delete(doc.ref);
  });
  const recipients = new Set<string>();
  rsvpSnap.forEach((d) => {
    recipients.add(z.string().parse(d.get("by")));
    batch.delete(d.ref, {exists: true});
  });
  // we do the following 3 steps sequentially as a failure in parallel can cause problems
  await storage.bucket().getFiles({
    prefix: `posts/${orgId}/${mediaId}/`,
  }).then(([files]) => {
    return Promise.all(files.filter((f) => !f.name.endsWith("/")).map((f) => f.delete()));
  });
  await batch.commit();
  const occurrenceDiff = oldPostData.occurrences.map((o: GathrPostOccurrence) => ({method: "REMOVE", location: o.location, startDate: o.startDate, endDate: o.endDate}));
  await sendCreateUpdateDeleteMessage("Delete", Array.from(recipients), authObj, postDoc.id, profileDoc.get("fullName"), updateMessage, "", oldPostData.title, occurrenceDiff);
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
  const [rsvpSnap, memberDoc, orgDoc] = await Promise.all([
    firestore.collection("rsvpMappings").where("on", "==", postDoc.id).get(),
    firestore.collection("memberLists").doc(postDocData.orgId).get(),
    firestore.collection("profileMappings").doc(orgId).get(),
  ]);
  const recipients = new Set(z.array(z.string()).parse(memberDoc.get("memberList")));
  rsvpSnap.docs.forEach((d) => {
    recipients.add(z.string().parse(d.get("by")));
  });
  const orgName = z.string().parse(orgDoc.get("fullName"));
  await sendPushNotifToMemberList(Array.from(recipients), {
    notification: {
      title: `[Message from ${orgName}] ${postDocData.title}`,
      body: message,
    },
    data: {
      mode: "postGenericUpdate",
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
}); // TODO: remove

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
  const postId = z.string().parse(req.body.postId);
  const occurrenceId = z.number().parse(req.body.occurrenceId);
  const additionalData = z.record(z.string(), z.string().or(z.array(z.string()))).parse(req.body.additionalData);
  const name = z.string().max(200).parse(req.body.name);
  const email = z.email().parse(req.body.email);
  const [postDoc, attendanceSnap] = await Promise.all([
    firestore.collection("posts").doc(postId).get(),
    firestore.collection("attendanceMappings").where("on", "==", postId).where("occurrenceId", "==", occurrenceId).where("by", "==", email).get(),
  ]);
  if (!email.endsWith(`@${postDoc.get("universityDomain")}`)) {
    throw new Error("Invalid university domain");
  }
  if (!attendanceSnap.empty) {
    res.send(false);
    return;
  }
  await firestore.collection("attendanceMappings").add({
    by: email,
    on: postId,
    at: Date.now(),
    byName: name,
    occurrenceId: occurrenceId,
    additionalData: additionalData,
  });
  res.send(true);
});

// export const expirePosts = onSchedule("0 */12 * * *", async () => {
//   const snapshot = await firestore.collection("posts").where("expired", "==", 0).where("endDate", "<", Date.now()).get();
//   const promises = snapshot.docs.map(async (doc) => doc.ref.update({expired: 1}));
//   await Promise.all(promises);
// });

export const advancePostOccurrence = onRequest({secrets: [CLOUD_TASKS_KEY]}, async (req, res) => {
  try {
    const secret = req.headers["x-internal-secret"];
    const expectedSecret = process.env.CLOUD_TASKS_KEY;
    if (!secret || secret !== expectedSecret) {
      res.status(401).send("Unauthorized");
      return;
    }
    const postId = z.string().parse(req.body.postId);
    const executeDate = z.number().parse(req.body.executeDate);
    if (Date.now() < executeDate) {
      await createCloudTask(expectedSecret, "advancePostOccurrenceQueue", "advancePostOccurrence", executeDate, {postId});
      res.status(200).send("Re-enqueued");
      return;
    }
    const postDoc = await firestore.collection("posts").doc(postId).get();
    if (!postDoc.exists) {
      res.status(200).send("Already deleted");
      return;
    }
    const endDate = z.number().parse(postDoc.get("endDate"));
    const startDate = z.number().parse(postDoc.get("startDate"));
    const location = z.string().parse(postDoc.get("location"));
    if (Date.now() > endDate) {
      const occurrences = postDoc.get("occurrences") as GathrPostOccurrence[];
      const foundIdx = z.number().refine((n) => n !== -1).parse(
        occurrences.findIndex((o) => o.startDate === startDate && o.endDate === endDate && o.location === location)
      );
      if (foundIdx === occurrences.length - 1) {
        await postDoc.ref.update({expired: 1});
        res.status(200).send("Expired");
      } else {
        const newOcc = occurrences[foundIdx + 1];
        await postDoc.ref.update({
          startDate: newOcc.startDate,
          endDate: newOcc.endDate,
          location: newOcc.location,
        });
        res.status(200).send("Advanced");
      }
    } else {
      res.status(200).send("Ignored");
    }
  } catch (e) {
    console.error(e);
    res.status(200).send("Terminated");
  }
});
