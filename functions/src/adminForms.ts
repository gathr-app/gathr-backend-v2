import {onCall} from "firebase-functions/https";
import {assertLoggedIn, firestore, getNameAndEmailForUid, getOrgDetailsFromAuth, getUniversityDomain, validateAdminBranchWriteAccess} from "./utils";
import {FormConfig, FormConfigSchema, RecipientConfigSchema, SubmissionCaseEventSchema} from "./types";
import {FieldValue} from "firebase-admin/firestore";
import {z} from "zod";
import {PROJECT_ID} from "./constants";

export const createUpdateForm = onCall({cors: PROJECT_ID === "gathr-v2-test" ? true : "https://getgathr.app"}, async (req) => {
  const authObj = assertLoggedIn(req.auth);
  const updateFormId = z.string().optional().parse(req.data?.updateFormId);
  const {email, name} = await getNameAndEmailForUid(authObj.uid);
  const userDetails = {
    id: authObj.uid,
    name: name,
    email: email,
  };
  if (updateFormId === undefined) {
    const tmpDate = new Date();
    tmpDate.setHours(24, 0, 0, 0);
    const formConfig: FormConfig = {
      title: "New Form",
      fields: [],
      settings: {
        published: false,
        recipients: {
          recipientSelectionType: "none",
        },
        deadline: {
          hasDeadline: true,
          date: tmpDate,
          allowLateSubmissions: false,
        },
      },
    };
    const finalFormConfig = {
      ...formConfig,
      createdBy: userDetails,
      updatedBy: userDetails,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      universityDomain: getUniversityDomain(authObj),
    };
    const formDocRef = await firestore.collection("formConfigs").add(finalFormConfig);
    return {formId: formDocRef.id};
  } else {
    const formConfig = FormConfigSchema.parse(req.data.formConfig);
    const formDocRef = firestore.collection("formConfigs").doc(updateFormId);
    const formDoc = await formDocRef.get();
    const oldRecipients = RecipientConfigSchema.parse(formDoc.get("settings.recipients"));
    if (oldRecipients.recipientSelectionType !== "none") {
      formConfig.settings.recipients = oldRecipients; // do not allow recipient change once defined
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
      // TODO
    } else {
      throw new Error("Invalid recipient selection");
    }
    const finalFormConfig = {
      ...formConfig,
      updatedBy: userDetails,
      updatedAt: FieldValue.serverTimestamp(),
    };
    await firestore.collection("formConfigs").doc(updateFormId).update(finalFormConfig);
    return {formId: updateFormId};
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
