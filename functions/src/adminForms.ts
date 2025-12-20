import {onCall} from "firebase-functions/https";
import {assertLoggedIn, auth, firestore, getAdminDetailsFromAuth, getCurrentTermKey, getNameAndEmailForUid, getOrgDetailsFromAuth, getUniversityDomain, storage, validateAdminBranchWriteAccess, validateOrgOwnerFormAccess} from "./utils";
import {FormConfig, FormConfigSchema, RecipientConfigSchema, SubmissionCaseEventSchema} from "./types";
import {FieldValue, Filter, Query} from "firebase-admin/firestore";
import {z} from "zod";

export const createUpdateForm = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const updateFormId = z.string().optional().parse(req.data?.updateFormId);
  const universityDomain = getUniversityDomain(authObj);
  const {isSuperAdmin, branchIds} = getAdminDetailsFromAuth(authObj);
  const branchIdsSet = new Set(branchIds);
  const [{email, name}, termKey] = await Promise.all([
    getNameAndEmailForUid(authObj.uid),
    getCurrentTermKey(authObj),
  ]);
  const userDetails = {
    id: authObj.uid,
    name: name,
    email: email,
  };
  if (updateFormId === undefined) {
    const formConfig: FormConfig = {
      title: "New Form",
      fields: [],
      settings: {
        published: false,
        recipients: {
          recipientSelectionType: "none",
        },
        deadline: {
          hasDeadline: false,
        },
        sharedWith: [],
      },
    };
    const now = Date.now();
    const finalFormConfig = {
      ...formConfig,
      createdBy: userDetails,
      updatedBy: userDetails,
      createdAt: now,
      updatedAt: now,
      universityDomain: universityDomain,
      termKey: termKey,
    };
    const formDocRef = await firestore.collection("formConfigs").add(finalFormConfig);
    return {formId: formDocRef.id};
  } else {
    const formConfig = FormConfigSchema.parse(req.data.formConfig);
    const formDocRef = firestore.collection("formConfigs").doc(updateFormId);
    const formDoc = await formDocRef.get();
    const oldRecipients = RecipientConfigSchema.parse(formDoc.get("settings.recipients"));
    const isExistingFormInInitState = oldRecipients.recipientSelectionType === "none";
    if (formConfig.settings.published && !isExistingFormInInitState) {
      formConfig.settings.recipients = oldRecipients; // do not allow recipient change once published
    }
    const batch = firestore.batch();
    let caseCreateFilter: (orgId: string, org: any) => boolean;
    if (formConfig.settings.published) {
      const allOrgsDoc = await firestore.collection("allOrgs").doc(universityDomain).get();
      const allOrgsData = allOrgsDoc.data();
      if (allOrgsData === undefined) throw new Error("All orgs data undefined");
      if (formConfig.settings.recipients.recipientSelectionType === "none") {
        throw new Error("Must specify recipients when publishing");
      } else if (formConfig.settings.recipients.recipientSelectionType === "choose-branches") {
        validateAdminBranchWriteAccess(authObj, formConfig.settings.recipients.branchIds);
        caseCreateFilter = (orgId: string, org: any) => org.branchIds.some((bId: number) => branchIdsSet.has(bId));
      } else if (formConfig.settings.recipients.recipientSelectionType === "all-orgs") {
        validateAdminBranchWriteAccess(authObj, []);
        caseCreateFilter = (orgId: string, org: any) => true;
      } else if (formConfig.settings.recipients.recipientSelectionType === "choose-orgs") {
        if (!isSuperAdmin) {
          for (const orgId of formConfig.settings.recipients.orgIds) {
            const orgBranches = allOrgsData[orgId].branchIds as number[];
            if (!orgBranches.some((bId) => branchIdsSet.has(bId))) throw new Error(`Cannot assign to ${orgId} using access ${branchIds}`);
          }
        }
        const recipientOrgIdsSet = new Set(formConfig.settings.recipients.orgIds);
        caseCreateFilter = (orgId: string, org: any) => recipientOrgIdsSet.has(orgId);
      } else {
        throw new Error("Invalid recipient selection");
      }
      if (isExistingFormInInitState) { // publishing for first time
        const now = Date.now();
        Object.entries(allOrgsDoc).forEach(([orgId, orgData]) => {
          if (caseCreateFilter(orgId, orgData)) {
            batch.create(
              firestore.collection("submissionCaseEvents").doc(),
              {
                status: "needs-submission",
                isLatest: true,
                timestamp: now,
                formId: updateFormId,
                orgId: orgId,
                termKey: termKey,
                positions: (formConfig.settings.recipients as any).positions,
                orgFullName: orgData.fullName,
              }
            );
          }
        });
      }
    }
    const sharedWithAssertionPromises = formConfig.settings.sharedWith.map(async (sW) => {
      if (sW.split("@")[1] !== universityDomain) throw new Error("Must share with same university domain");
      await auth.getUserByEmail(sW);
    });
    await Promise.all(sharedWithAssertionPromises);
    const finalFormConfig = {
      ...formConfig,
      updatedBy: userDetails,
      updatedAt: Date.now(),
    };
    batch.create(firestore.collection("formConfigs").doc(updateFormId), finalFormConfig);
    await batch.commit();
    return {formId: updateFormId};
  }
});

export const getAdminForms = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const filter = z.enum(["all", "published", "draft"]).parse(req.data.filter);
  const batchSize = z.number().max(30).parse(req.data.batchSize);
  const lastVisible = z.number().nullable().parse(req.data.lastVisible);
  const {isSuperAdmin} = getAdminDetailsFromAuth(authObj);
  const termKey = await getCurrentTermKey(authObj);

  let q: Query = firestore.collection("formConfigs");
  q = q.where("universityDomain", "==", getUniversityDomain(authObj));
  q = q.where("termKey", "==", termKey);
  if (filter === "published") {
    q = q.where("settings.published", "==", true);
  } else if (filter === "draft") {
    q = q.where("settings.published", "==", false);
  }
  if (!isSuperAdmin) {
    q = q.where(Filter.or(
      Filter.where("createdBy.id", "==", authObj.uid),
      Filter.where("settings.sharedWith", "array-contains", authObj.token.email),
    ));
  }
  q = q.orderBy("updatedAt", "desc");
  q = q.limit(batchSize);
  if (lastVisible) {
    q = q.startAfter(lastVisible);
  }

  const querySnapshot = await q.get();
  const forms = querySnapshot.docs.map((doc) => ({
    id: doc.id,
    ...doc.data() as any,
  }));

  return {
    forms,
    lastVisible: forms.length === batchSize ? forms[forms.length - 1].updatedAt : null,
  };
});

export const getAdminSubmissionCaseEventsPerForm = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const filter = z.enum(["all", "needs-submission", "needs-review", "needs-clarification", "closed-approved", "closed-denied"]).parse(req.data.filter);
  const formId = z.string().parse(req.data.formId);
  const batchSize = z.number().max(30).parse(req.data.batchSize);
  const lastVisible = z.number().nullable().parse(req.data.lastVisible);
  const {isSuperAdmin} = getAdminDetailsFromAuth(authObj);
  const [termKey, formDoc] = await Promise.all([
    getCurrentTermKey(authObj),
    firestore.collection("formConfigs").doc(formId).get(),
  ]);
  const formCreatedByUid = z.string().parse(formDoc.get("createdBy.id"));
  const formSharedWith = z.array(z.string()).parse(formDoc.get("settings.sharedWith"));
  const formTermKey = z.string().parse(formDoc.get("termKey"));
  const formUniversityDomain = z.string().parse(formDoc.get("universityDomain"));

  if (getUniversityDomain(authObj) !== formUniversityDomain) {
    throw new Error(`User ${authObj.uid} cannot access university domain ${formUniversityDomain}`);
  }
  if (!isSuperAdmin) {
    if (authObj.uid !== formCreatedByUid && !formSharedWith.includes(authObj.token.email!)) {
      throw new Error(`User ${authObj.uid} cannot access form ${formId}`);
    }
    if (termKey !== formTermKey) {
      throw new Error(`Cannot access term ${formTermKey} with current as ${termKey}`);
    }
  }

  let q: Query = firestore.collection("submissionCaseEvents");
  q = q.where("formId", "==", formId);
  q = q.where("isSubmission", "==", true);
  if (filter !== "all") {
    q = q.where("status", "==", filter);
  }
  q = q.orderBy("updatedAt", "desc");
  q = q.limit(batchSize);
  if (lastVisible) {
    q = q.startAfter(lastVisible);
  }

  const querySnapshot = await q.get();
  const cases = querySnapshot.docs.map((doc) => doc.data());

  return {
    cases,
    lastVisible: cases.length === batchSize ? cases[cases.length - 1].updatedAt : null,
  };
});

export const getOrganizationLatestCases = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const {orgId} = getOrgDetailsFromAuth(authObj);
  const [orgOwnerSnap, termKey] = await Promise.all([
    firestore.collection("licensedOrgOwnerMappings").where("orgId", "==", orgId).where("email", "==", authObj.token.email).get(),
    getCurrentTermKey(authObj),
  ]);
  if (orgOwnerSnap.docs.length === 0) throw new Error(`Owner mapping missing for user ${authObj.uid} on org ${orgId}`);
  const orgPositions = orgOwnerSnap.docs.map((doc) => z.string().parse(doc.get("position")));

  const querySnapshot = await firestore.collection("submissionCaseEvents")
    .where("termKey", "==", termKey)
    .where("orgId", "==", orgId)
    .where("isLatest", "==", true)
    .where("positions", "array-contains-any", orgPositions)
    .get();

  const cases = querySnapshot.docs.map((doc) => ({
    id: doc.id,
    ...doc.data() as any,
  }));
  return cases;
});

export const newCaseEventByOrganization = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const formId = z.string().parse(req.data.formId);
  const submissionCaseEvent = SubmissionCaseEventSchema.parse(req.data.submissionCaseEvent);
  const {name, email} = await getNameAndEmailForUid(authObj.uid);
  const userRecord = {
    id: authObj.uid,
    name: name,
    email: email,
  };

  const { orgId, formDoc } = await validateOrgOwnerFormAccess(authObj, formId);
  const formFields = z.array(z.any()).parse(formDoc.get("fields"));
  if (submissionCaseEvent.type === "needs-review") {
    const requiredFields = formFields.filter((f) => f.required);
    if (!requiredFields.every((f) => Object.hasOwn(submissionCaseEvent.responses, f.id))) {
      throw new Error("Missing required responses for form");
    }
    const submissionCaseSnap = await firestore.collection("submissionCaseEvents")
      .where("orgId", "==", orgId)
      .where("formId", "==", formId)
      .where("isLatest", "==", true)
      .get();
    if (submissionCaseSnap.docs.length !== 1) {
      throw new Error(`Expected exactly one latest submission case for org ${orgId} and form ${formId}, found ${submissionCaseSnap.docs.length}`);
    }
    const latestStatus = submissionCaseSnap.docs[0].get("status");
    if (latestStatus !== "needs-submission") {
      throw new Error(`Cannot submit new submission when latest status is ${latestStatus}`);
    }
    const requiredFieldsSet = new Set(requiredFields);
    const fileFieldIds = formFields.filter((f) => f.type === "file-upload").map((f) => f.id as string);
    fileFieldIds.sort((a, b) => a.localeCompare(b));
    const bucket = storage.bucket();
    const fileCopyPromises = fileFieldIds.map(async (fieldId, i) => {
      const targetFile = bucket.file(`tempFormFiles/${orgId}/file_${i}`);
      const [exists] = await targetFile.exists();
      if (exists) {
        await targetFile.copy(`formFiles/${formId}/${orgId}/${fieldId}`);
      } else if (requiredFieldsSet.has(fieldId)) {
        throw new Error(`Missing required file on ${fieldId} for form Id ${formId} submitted by ${orgId}`);
      }
    });
    await Promise.all(fileCopyPromises);
    const cleanupFilesPromise = bucket.getFiles({
      prefix: `tempFormFiles/${orgId}/`,
    }).then(([files_]) => {
      const files = files_.filter((f) => !f.name.endsWith("/"));
      return Promise.all(files.map((f) => f.delete()));
    });
    const batch = firestore.batch();
    const now = Date.now();
    batch.update(
      submissionCaseSnap.docs[0].ref,
      {isLatest: false},
    );
    const newCaseData = {...submissionCaseSnap.docs[0].data()};
    batch.create(
      firestore.collection("submissionCaseEvents").doc(),
      {
        ...newCaseData,
        status: "needs-review",
        isLatest: true,
        isSubmission: true,
        isResubmission: false,
        timestamp: now,
      },
    );
    await Promise.all([
      cleanupFilesPromise,
      batch.commit(),
    ]);
  } else {
    console.log("TODO");
  }
  await firestore.collection("submissionCaseEvents").add({
    ...submissionCaseEvent,
    formId: formId,
    orgId: orgId,
    timestamp: Date.now(),
    createdBy: userRecord,
  });
});
