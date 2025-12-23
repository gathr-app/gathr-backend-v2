import {onCall} from "firebase-functions/https";
import {assertLoggedIn, auth, firestore, getAdminDetailsFromAuth, getCurrentTermKey, getNameAndEmailForUid, getOrgDetailsFromAuth, getUniversityDomain, storage, validateAdminFormAccess, validateOrgOwnerFormAccess} from "./utils";
import {FormConfig, FormConfigSchema, RecipientConfigSchema, SubmissionCaseEventSchema} from "./types";
import {Filter, Query} from "firebase-admin/firestore";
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
      isInit: true,
    };
    const formDocRef = await firestore.collection("formConfigs").add(finalFormConfig);
    return {formId: formDocRef.id};
  } else {
    const formConfig = FormConfigSchema.parse(req.data.formConfig);
    const formDocRef = firestore.collection("formConfigs").doc(updateFormId);
    const formDoc = await formDocRef.get();
    const oldRecipients = RecipientConfigSchema.parse(formDoc.get("settings.recipients"));
    const oldIsInit = z.boolean().parse(formDoc.get("isInit"));
    if (!oldIsInit) {
      formConfig.settings.recipients = oldRecipients; // do not allow recipient change once published
    }
    const batch = firestore.batch();
    let caseCreateFilter: ({orgId, orgData}: { orgId?: string; orgData?: any }) => boolean;
    if (formConfig.settings.published) {
      const allOrgsDoc = await firestore.collection("allOrgs").doc(universityDomain).get();
      const allOrgsData = allOrgsDoc.data();
      if (allOrgsData === undefined) throw new Error("All orgs data undefined");
      if (formConfig.settings.recipients.recipientSelectionType === "none") {
        throw new Error("Must specify recipients when publishing");
      } else if (formConfig.settings.recipients.recipientSelectionType === "choose-branches") {
        for (const id of formConfig.settings.recipients.branchIds) {
          if (!branchIds.includes(id)) {
            throw new Error(`User with uid ${authObj.uid} not allowed to access branch ${id}`);
          }
        }
        caseCreateFilter = ({orgData}) => orgData.branchIds.some((bId: number) => branchIdsSet.has(bId));
      } else if (formConfig.settings.recipients.recipientSelectionType === "all-orgs") {
        if (!isSuperAdmin) throw new Error("Only super admins can send to all orgs");
        caseCreateFilter = () => true;
      } else if (formConfig.settings.recipients.recipientSelectionType === "choose-orgs") {
        if (!isSuperAdmin) {
          for (const orgId of formConfig.settings.recipients.orgIds) {
            const orgBranches = allOrgsData[orgId].branchIds as number[];
            if (!orgBranches.some((bId) => branchIdsSet.has(bId))) throw new Error(`Cannot assign to ${orgId} using access ${branchIds}`);
          }
        }
        const recipientOrgIdsSet = new Set(formConfig.settings.recipients.orgIds);
        caseCreateFilter = ({orgId}) => recipientOrgIdsSet.has(orgId!);
      } else {
        throw new Error("Invalid recipient selection type");
      }
      if (oldIsInit) { // publishing for first time
        const now = Date.now();
        Object.entries(allOrgsData).forEach(([orgId, orgData]) => {
          if (caseCreateFilter({orgId, orgData})) {
            batch.create(
              firestore.collection("submissionCaseEvents").doc(),
              {
                status: "needs-submission",
                isLatest: true,
                timestamp: now,
                createdBy: userDetails,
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
      isInit: oldIsInit && !formConfig.settings.published,
    };
    batch.update(firestore.collection("formConfigs").doc(updateFormId), finalFormConfig);
    await batch.commit();
    return {formId: updateFormId};
  }
});

export const getForm = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const formId = z.string().parse(req.data.formId);
  let formDoc;
  if (authObj.token.a) {
    ({formDoc} = await validateAdminFormAccess(authObj, formId));
  } else if (authObj.token.o) {
    ({formDoc} = await validateOrgOwnerFormAccess(authObj, formId));
  } else {
    throw new Error("Invalid auth token for getting form");
  }
  if (!formDoc.exists) throw new Error(`Form with id ${formId} does not exist`);
  const formData = formDoc.data();
  return {
    id: formDoc.id,
    ...formData as any,
  };
});

export const getSubmissionCaseEvent = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const caseEventId = z.string().parse(req.data.caseEventId);
  const caseEventDoc = await firestore.collection("submissionCaseEvents").doc(caseEventId).get();
  const formId = z.string().parse(caseEventDoc.get("formId"));
  if (authObj.token.a) {
    await validateAdminFormAccess(authObj, formId);
  } else if (authObj.token.o) {
    await validateOrgOwnerFormAccess(authObj, formId);
  } else {
    throw new Error("Invalid auth token for getting form");
  }
  const caseEventData = caseEventDoc.data()!;
  return {
    id: caseEventDoc.id,
    ...caseEventData as any,
  };
});

export const getSubmissionCaseAllEvents = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const formId = z.string().parse(req.data.formId);
  let formDoc;
  if (authObj.token.a) {
    ({formDoc} = await validateAdminFormAccess(authObj, formId));
  } else if (authObj.token.o) {
    ({formDoc} = await validateOrgOwnerFormAccess(authObj, formId));
  } else {
    throw new Error("Invalid auth token for getting form");
  }
  const orgId = z.string().parse(formDoc.get("orgId"));
  const snap = await firestore.collection("submissionCaseEvents")
    .where("orgId", "==", orgId)
    .where("formId", "==", formId)
    .get();
  const docs = snap.docs.map((d) => ({
    id: d.id,
    ...d.data(),
  }));
  docs.sort((a, b) => (a as any).timestamp - (b as any).timestamp);
  return docs;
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
  type Filter = "all" | "awaiting-response" | "awaiting-review" | "approved" | "denied";
  const authObj = assertLoggedIn(req.auth);
  const allFilters = ["all", "awaiting-response", "awaiting-review", "approved", "denied"] as Filter[];
  const filter = z.enum(allFilters).parse(req.data.filter);
  const formId = z.string().parse(req.data.formId);
  const batchSize = z.number().max(30).parse(req.data.batchSize);
  const lastVisible = z.tuple([z.number(), z.string()]).nullable().parse(req.data.lastVisible);
  const fetchMetrics = z.boolean().parse(req.data.fetchMetrics);

  await validateAdminFormAccess(authObj, formId);

  const applyFilterToQuery = (query: Query, filter: Filter) => {
    if (filter === "all") return query;
    if (filter === "awaiting-response") return query.where("status", "in", ["needs-submission", "needs-clarification"]);
    if (filter === "awaiting-review") return query.where("status", "in", ["needs-review", "custom"]);
    if (filter === "approved") return query.where("status", "==", "closed-approved");
    if (filter === "denied") return query.where("status", "==", "closed-denied");
    throw new Error("Invalid input");
  };

  const baseQuery: Query = firestore.collection("submissionCaseEvents").where("formId", "==", formId).where("isLatest", "==", true);
  let q: Query = baseQuery;
  q = applyFilterToQuery(q, filter);
  q = q.orderBy("timestamp", "desc").orderBy("__name__");
  q = q.limit(batchSize);
  if (lastVisible) {
    q = q.startAfter(...lastVisible);
  }

  let metricsFetchPromise: Promise<number[] | null> = Promise.resolve(null);
  if (fetchMetrics) {
    const queries = allFilters.map((filter) => applyFilterToQuery(baseQuery, filter).count().get());
    metricsFetchPromise = Promise.all(queries).then((snaps) => snaps.map((snap) => snap.data().count));
  }

  const [querySnapshot, metrics] = await Promise.all([q.get(), metricsFetchPromise]);
  const cases = querySnapshot.docs.map((doc) => ({
    id: doc.id,
    ...doc.data() as any,
  }));

  return {
    cases,
    lastVisible: cases.length === batchSize ? [
      cases[cases.length - 1].timestamp,
      cases[cases.length - 1].id,
    ] : null,
    metrics,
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

  const {orgId, formDoc} = await validateOrgOwnerFormAccess(authObj, formId);
  const formFields = z.array(z.any()).parse(formDoc.get("fields"));
  if (submissionCaseEvent.status === "needs-review") {
    const requiredFields = formFields.filter((f) => f.required);
    const submissionFieldIdSet = new Set(submissionCaseEvent.responses.map((r) => r.id));
    if (!requiredFields.every((f) => submissionFieldIdSet.has(f.id))) {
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
      const targetFile = bucket.file(`tempFormFiles/${authObj.uid}/file_${i}`);
      const [exists] = await targetFile.exists();
      if (exists) {
        await targetFile.copy(`formFiles/${formId}/${orgId}/${fieldId}`);
      } else if (requiredFieldsSet.has(fieldId)) {
        throw new Error(`Missing required file on ${fieldId} for form Id ${formId} submitted by ${orgId}`);
      }
    });
    await Promise.all(fileCopyPromises);
    const cleanupFilesPromise = bucket.getFiles({
      prefix: `tempFormFiles/${authObj.uid}/`,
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
    const oldCaseData = {...submissionCaseSnap.docs[0].data()};
    batch.create(
      firestore.collection("submissionCaseEvents").doc(),
      {
        ...oldCaseData,
        ...submissionCaseEvent,
        isLatest: true,
        isResubmission: false,
        timestamp: now,
        createdBy: userRecord,
      },
    );
    await Promise.all([
      cleanupFilesPromise,
      batch.commit(),
    ]);
  } else {
    console.log("TODO");
  }
});
