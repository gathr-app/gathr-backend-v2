import {onCall} from "firebase-functions/https";
import {assertLoggedIn, auth, firestore, getAdminDetailsFromAuth, getBranchIdsForOrgOwner, getCurrentTermKey, getNameAndEmailForUid, getOrgDetailsFromAuth, getPositionsForOrgOwner, getUniversityDomain, validateAdminBranchWriteAccess} from "./utils";
import {FormConfig, FormConfigSchema, RecipientConfigSchema, SubmissionCaseEventSchema} from "./types";
import {FieldValue, Filter, Query} from "firebase-admin/firestore";
import {z} from "zod";
import {PROJECT_ID} from "./constants";

export const createUpdateForm = onCall({cors: PROJECT_ID === "gathr-v2-test" ? true : "https://getgathr.app"}, async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const updateFormId = z.string().optional().parse(req.data?.updateFormId);
  const [{email, name}, termKey] = await Promise.all([
    getNameAndEmailForUid(authObj.uid),
    getCurrentTermKey(authObj),
  ]);
  const userDetails = {
    id: authObj.uid,
    name: name,
    email: email,
  };
  const universityDomain = getUniversityDomain(authObj);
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
    if (oldRecipients.recipientSelectionType !== "none" && formConfig.settings.published) {
      formConfig.settings.recipients = oldRecipients; // do not allow recipient change once published
    }
    if (formConfig.settings.recipients.recipientSelectionType === "none") {
      if (formConfig.settings.published) {
        throw new Error("Must specify recipients when publishing");
      }
    } else if (formConfig.settings.recipients.recipientSelectionType === "choose-branches") {
      validateAdminBranchWriteAccess(authObj, formConfig.settings.recipients.branchIds);
    } else if (formConfig.settings.recipients.recipientSelectionType === "all-orgs") {
      validateAdminBranchWriteAccess(authObj, []);
    } else if (formConfig.settings.recipients.recipientSelectionType === "choose-orgs") {
      const {isSuperAdmin, branchIds} = getAdminDetailsFromAuth(authObj);
      if (!isSuperAdmin) {
        const branchIdsSet = new Set(branchIds);
        const allOrgDoc = await firestore.collection("allOrgs").doc(universityDomain).get();
        const allOrgData = allOrgDoc.data();
        if (allOrgData === undefined) throw new Error("All org data undefined");
        for (const orgId of formConfig.settings.recipients.orgIds) {
          const orgBranches = allOrgData[orgId].branchIds as number[];
          if (!orgBranches.some((bId) => branchIdsSet.has(bId))) throw new Error(`Cannot assign to ${orgId} using access ${branchIds}`);
        }
      }
    } else {
      throw new Error("Invalid recipient selection");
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
    await firestore.collection("formConfigs").doc(updateFormId).update(finalFormConfig);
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
      Filter.where("settings.sharedWith", "array-contains", authObj.uid),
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
    lastVisible: forms.length > 0 ? forms[forms.length - 1].updatedAt : null,
  };
});

export const getOrganizationForms = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const {orgId} = getOrgDetailsFromAuth(authObj);
  const termKey = await getCurrentTermKey(authObj);

  const [orgBranchIds, positions] = await Promise.all([
    getBranchIdsForOrgOwner(authObj),
    getPositionsForOrgOwner(authObj),
  ]);
  const positionsSet = new Set(positions);

  const q = firestore.collection("formConfigs")
    .where("universityDomain", "==", getUniversityDomain(authObj))
    .where("termKey", "==", termKey)
    .where("settings.published", "==", true)
    .where(Filter.or(
      Filter.where("settings.recipients.recipientSelectionType", "==", "all-orgs"),
      Filter.where("settings.recipients.orgIds", "array-contains", orgId),
      Filter.where("settings.recipients.branchIds", "array-contains-any", orgBranchIds)
    ));

  const querySnapshot = await q.get();
  const forms = querySnapshot.docs.map((doc) => ({
    id: doc.id,
    ...doc.data() as any,
  })).filter((item) =>
    item.settings.recipients.positions.some((pos: string) => positionsSet.has(pos))
  );
  return forms;
});

// export const getForm = onCall(async (req) => {
//   const authObj = assertLoggedIn(req.auth);
//   const formId = z.string().parse(req.data.formId);
//   if (Array.isArray(authObj.token.a)) {
//     const [formDoc, termKey] = await Promise.all([
//       firestore.collection("formConfigs").doc(formId).get(),
//       getCurrentTermKey(authObj),
//     ]);
//     const formData = formDoc.data() as any;
//     if (formData === undefined) throw new Error(`Form ID ${formId} does not exist`);
//     const finalFormData = { formId, ...formData };
//     const { isSuperAdmin } = getAdminDetailsFromAuth(authObj);
//     if (getUniversityDomain(authObj) !== finalFormData.universityDomain) throw new Error("Cannot access form in another domain");
//     if (isSuperAdmin) {
//       return finalFormData;
//     }
//     if (finalFormData.termKey !== termKey) throw new Error("Cannot access form from a different term");
//     if (!(finalFormData.createdBy.id === authObj || finalFormData.settings.sharedWith.includes(authObj.token.email))) throw new Error(`Admin ${authObj.uid} does not have access to form ${formId}`);
//   } else {
//     const [formDoc, termKey, positions] = await Promise.all([
//       firestore.collection("formConfigs").doc(formId).get(),
//       getCurrentTermKey(authObj),
//       getPositionsForOrgOwner(authObj),
//     ]);
//     const positionsSet = new Set(positions);
//     const formData = formDoc.data() as any;
//     if (formData === undefined) throw new Error(`Form ID ${formId} does not exist`);
//     const finalFormData = { formId, ...formData };
//     const { orgId } = getOrgDetailsFromAuth(authObj);
//     if (getUniversityDomain(authObj) !== finalFormData.universityDomain) throw new Error("Cannot access form in another domain");
//     if (finalFormData.termKey !== termKey) throw new Error("Cannot access form from a different term");
//     if (!finalFormData.settings.published) throw new Error("Cannot access unpublished form");
//     if (!finalFormData.settings.recipients.positions.some((pos: string) => positionsSet.has(pos))) throw new Error("Form not assigned to this position");
//     if (!(
//       finalFormData.settings.recipients.recipientSelectionType === "all-orgs" ||
//       finalFormData.settings.recipients.branchIds
//     ))
//   }
//   return {
//     formId,
//     ...formData,
//   };
// });

export const newCaseEvent = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const formId = z.string().parse(req.data.formId);
  const submissionCaseEvent = SubmissionCaseEventSchema.parse(req.data.submissionCaseEvent);
  const {name, email} = await getNameAndEmailForUid(authObj.uid);
  const userRecord = {
    id: authObj.uid,
    name: name,
    email: email,
  };
  let formBranchIds: number[];
  if (submissionCaseEvent.type === "submitted") {
    const {orgId} = getOrgDetailsFromAuth(authObj);
    const [orgDoc, formDoc] = await Promise.all([
      firestore.collection("profileMappings").doc(orgId).get(),
      firestore.collection("formConfigs").doc(formId).get(),
    ]);
    formBranchIds = z.array(z.number()).parse(formDoc.get("settings.recipients.branchIds"));
    const formLabels = z.array(z.any()).parse(formDoc.get("fields")).map((f) => f?.label);
    if (formLabels.length !== Object.keys(submissionCaseEvent.responses).length || !formLabels.every((l) => Object.hasOwn(submissionCaseEvent.responses, l))) {
      throw new Error("Invalid responses for form");
    }
    const orgBranch = z.number().parse(orgDoc.get("branchId"));
    if (formBranchIds.length !== 0 && !formBranchIds.includes(orgBranch)) {
      throw new Error("Not allowed to submit this form");
    }
  } else {
    const formDoc = await firestore.collection("formConfigs").doc(formId).get();
    formBranchIds = z.array(z.number()).parse(formDoc.get("settings.recipients.branchIds"));
  }
  await firestore.collection("submissionCaseEvents").add({
    ...submissionCaseEvent,
    formId: formId,
    branchIds: formBranchIds,
    timestamp: FieldValue.serverTimestamp(),
    createdBy: userRecord,
  });
});
