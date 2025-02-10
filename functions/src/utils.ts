import {AuthData} from "firebase-functions/tasks";
import * as admin from "firebase-admin";
import {HttpsError, FunctionsErrorCode} from "firebase-functions/https";
import * as crypto from "crypto";
import {BaseMessage} from "firebase-admin/lib/messaging/messaging-api";
import {drive_v3, forms_v1, google} from "googleapis";

export const ATTENDANCE_FOLDER_ID = "1AFAVeTY_oK680_GCVuUhd12l7bz6iU1N";

const googleAuth = new google.auth.GoogleAuth({
  scopes: [
    "https://www.googleapis.com/auth/forms.body",
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/forms.responses.readonly",
  ],
});

const forms = google.forms({version: "v1", auth: googleAuth});
const drive = google.drive({version: "v3", auth: googleAuth});

export const provisionNewAttendanceForm = async (eventTitle: string, email: string): Promise<string | null> => {
  try {
    const docTitle = `${eventTitle} - Attendance Form`;
    const formResponse = await forms.forms.create({
      requestBody: {info: {title: docTitle, documentTitle: docTitle}},
    });

    const formId = formResponse.data.formId;
    if (!formId) throw new Error("Failed to create Google Form.");

    await forms.forms.batchUpdate({
      formId,
      requestBody: {
        requests: [
          {
            createItem: {
              item: {
                title: "Name",
                questionItem: {
                  question: {
                    required: true,
                    textQuestion: {},
                    questionId: "00000000",
                  },
                },
              },
              location: {index: 0},
            },
          },
          {
            createItem: {
              item: {
                title: "Email",
                questionItem: {
                  question: {
                    required: true,
                    textQuestion: {},
                    questionId: "00000001",
                  },
                },
              },
              location: {index: 1},
            },
          },
          {
            createItem: {
              item: {
                title: "Do not delete the Name and Email fields above or Gathr will not be able to track responses to this form. Also, be sure to generate your attendance link from Gathr (and not directly through this Google Form) in order to conveniently prefill the name and email of your respondents!",
                textItem: {},
              },
              location: {index: 2},
            },
          },
        ],
      },
    });

    await drive.permissions.create({
      fileId: formId,
      requestBody: {role: "writer", type: "user", emailAddress: email},
    });
    await drive.files.update({
      fileId: formId,
      addParents: ATTENDANCE_FOLDER_ID,
      removeParents: "root",
      fields: "id, parents",
    });

    return formId;
  } catch (err) {
    console.error(err);
    return null;
  }
};

export const getFormFiles = async () => {
  let res = await drive.files.list({
    q: "mimeType='application/vnd.google-apps.form'",
    fields: "files(id, name), nextPageToken",
  });
  let nextPageToken: string | null | undefined = res.data.nextPageToken;
  const files: drive_v3.Schema$File[] = res.data.files ?? [];
  while (nextPageToken) {
    res = await drive.files.list({
      q: "mimeType='application/vnd.google-apps.form'",
      fields: "files(id, name), nextPageToken",
      pageToken: nextPageToken,
    });
    if (res.data.files) {
      files.push(...res.data.files);
    }
    nextPageToken = res.data.nextPageToken;
  }
  return files;
};

export const retrieveFormResponsesHelper = async (formId: string | null | undefined): Promise<forms_v1.Schema$FormResponse[] | null> => {
  try {
    if (!formId) throw new Error("Form ID not defined");
    let response = await forms.forms.responses.list({formId});
    let nextPageToken = response.data.nextPageToken;
    const data = response.data.responses ?? [];
    while (nextPageToken) {
      response = await forms.forms.responses.list({formId, pageToken: nextPageToken});
      if (response.data.responses) {
        data.push(...response.data.responses);
      }
      nextPageToken = response.data.nextPageToken;
    }
    return data;
  } catch (error) {
    console.error(error);
    return null;
  }
};

export const saveFormDataHelper = async (formId: string | null | undefined, formData: forms_v1.Schema$FormResponse[] | null): Promise<boolean> => {
  try {
    if (!formData) throw new Error("Form data is null");
    const assertString = (str: string | undefined | null) => {
      if (!str) {
        throw new Error(`Expected string, received: ${str}`);
      }
      return str;
    };
    const batch = firestore.batch();
    for (const response of formData) {
      const formDocData: {
        name: string | null,
        email: string | null,
        additionalData: Record<string, string | string[]>
      } = {
        name: null,
        email: null,
        additionalData: {},
      };
      const answers = response.answers;
      console.log(JSON.stringify(answers));
      if (!answers) {
        throw new Error("No answers found");
      }
      for (const [key, val] of Object.entries(answers)) {
        if (val.questionId === "00000000") {
          formDocData.name = assertString(val.textAnswers?.answers?.[0]?.value);
        } else if (val.questionId === "00000001") {
          formDocData.email = assertString(val.textAnswers?.answers?.[0]?.value);
        } else {
          const subAnswers = val.textAnswers?.answers;
          if (subAnswers) {
            if (subAnswers.length === 1) {
              formDocData.additionalData[key] = assertString(subAnswers[0].value);
            } else {
              formDocData.additionalData[key] = subAnswers.map((ans) => assertString(ans.value));
            }
          }
        }
      }
      if (formDocData.name === null || formDocData.email === null) {
        throw new Error("Either name or email is null");
      }
      console.log("create batch");
      batch.create(
        firestore.collection("formResponses").doc(assertString(response.responseId)),
        {
          ...formDocData,
          createdAt: new Date(assertString(response.createTime)).getTime(),
          formId: assertString(formId),
        },
      );
    }
    await batch.commit();
    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
};

export const deleteDriveFile = async (fileId: string) => {
  await drive.files.delete({fileId: fileId});
};

export const firestore = admin.firestore();
export const messaging = admin.messaging();
export const auth = admin.auth();
export const storage = admin.storage();


const httpsError = (code: FunctionsErrorCode, message: string): HttpsError => {
  return new HttpsError(code, message);
};

export const assertAllKeys:
  (obj: object | null | undefined, keys: string[]) => void = (obj, keys) => {
    if (obj === null || obj === undefined) {
      throw httpsError("invalid-argument", "Object is null or undefined");
    }
    for (const key of keys) {
      if (!(key in obj)) {
        throw httpsError("invalid-argument", `Missing required key: ${key}`);
      }
    }
  };

export const assertLoggedIn:
  (auth: AuthData | undefined) => AuthData = (auth) => {
    if (!auth) {
      throw httpsError(
        "unauthenticated",
        "You have to be signed in to view this resource",
      );
    }
    return auth;
  };

export const secondsSince1970: () => number = () => (
  Math.floor(Date.now() / 1000)
);

export const validateArg = (
  arg: unknown,
  key: string,
  validator: (arg: unknown) => boolean
): void => {
  if (!validator(arg)) {
    throw httpsError("invalid-argument", `Validation failed for input ${key}: ${arg}`);
  }
};

export const getUserId = async (authObj: AuthData): Promise<string> => {
  const user = await auth.getUser(authObj.uid);
  const tok = user.customClaims?.ig;
  if (!tok) {
    throw httpsError("unauthenticated", "No IG token found");
  }
  const igUrl = `https://graph.instagram.com/v22.0/me?fields=user_id&access_token=${tok}`;
  const response = await fetch(igUrl, {method: "GET"});
  const respJson = await response.json();
  if (respJson.user_id === undefined) {
    throw httpsError("permission-denied", "Could not find user ID associated with token");
  }
  return respJson.user_id;
};

export const getUniversityDomain = (authObj: AuthData): string => {
  const email = authObj.token.email;
  if (!email) {
    throw httpsError("unauthenticated", "Email not found");
  }
  return email.split("@")[1];
};

export const generateToken = (payload: object, secret: string): string => {
  const stringPayload = JSON.stringify(payload);
  const base64Payload = Buffer.from(stringPayload).toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(base64Payload)
    .digest("base64url");
  const tokenObj = {
    payload: base64Payload,
    signature: signature,
  };
  return Buffer.from(JSON.stringify(tokenObj)).toString("base64url");
};

export const decodeToken = (token: string, secret: string, expectedKeys: string[]): object => {
  const tokenString = Buffer.from(token, "base64url").toString();
  const {payload, signature} = JSON.parse(tokenString);
  if (!payload || !signature) {
    throw new Error(`Invalid decoded token: ${tokenString}`);
  }
  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");
  if (signature !== expectedSignature) {
    throw new Error("Invalid token signature");
  }
  const stringPayload = Buffer.from(payload, "base64url").toString();
  const objPayload = JSON.parse(stringPayload) as object;
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(objPayload, key)) {
      throw new Error(`Could not find property: ${key}`);
    }
  }
  return objPayload;
};

export const sendPushNotifToUid = async (uid: string, message: BaseMessage): Promise<boolean> => {
  try {
    const snapshot = await firestore.collection("fcmTokens").where("user", "==", uid).get();
    const tokens = snapshot.docs.map((doc) => doc.data().tok as string);
    await messaging.sendEachForMulticast({
      ...message,
      tokens,
    });
    return true;
  } catch {
    return false;
  }
};
