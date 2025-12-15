import { onCall } from "firebase-functions/https";
import { assertLoggedIn, firestore, getAdminDetailsFromAuth, getNameAndEmailForUid, getOrgDetailsFromAuth, validateAdminBranchWriteAccess } from "./utils";
import { FormConfig, FormConfigSchema, RecipientConfigSchema, SubmissionCaseEventSchema } from "./types";
import { FieldValue } from "firebase-admin/firestore";
import { z } from "zod";

export const createUpdateForm = onCall(async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const formConfig = FormConfigSchema.parse(req.data.formConfig);
  const updateFormId = z.string().optional().parse(req.data.updateFormId);
  const {email, name} = await getNameAndEmailForUid(authObj.uid);
  const userDetails = {
    id: authObj.uid,
    name: name,
    email: email,
  };
  if (updateFormId === undefined) {
    validateAdminBranchWriteAccess(authObj, formConfig.settings.recipients.branchIds);
    const finalFormConfig = {
      ...formConfig,
      createdBy: userDetails,
      updatedBy: userDetails,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    const formDocRef = await firestore.collection("formConfigs").add(finalFormConfig)
    return { formId: formDocRef.id };
  } else {
    const formDocRef = firestore.collection("formConfigs").doc(updateFormId);
    const formDoc = await formDocRef.get();
    const oldRecipients = RecipientConfigSchema.parse(formDoc.get("settings.recipients"));
    validateAdminBranchWriteAccess(authObj, oldRecipients.branchIds);
    const finalFormConfig = {
      ...formConfig,
      updatedBy: userDetails,
      updatedAt: FieldValue.serverTimestamp(),
    };
    finalFormConfig.settings.recipients = oldRecipients; // do not allow recipient change
    await firestore.collection("formConfigs").doc(updateFormId).update(finalFormConfig);
    return { formId: updateFormId };
  }
});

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
    ])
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
