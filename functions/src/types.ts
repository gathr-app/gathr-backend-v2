import {z} from "zod";

/* =========================================
COMMON
========================================= */

// const UserDetailsSchema = z.object({
//   id: z.string(),
//   name: z.string(),
//   email: z.string(),
// });

/* =========================================
FORMS
========================================= */

// enums

const FieldTypeSchema = z.enum([
  "short-text",
  "long-text",
  "multiple-choice",
  "checkboxes",
  "dropdown",
  "file-upload",
  "date-time",
]);

const ActionTypeSchema = z.enum([
  "show",
  "hide",
  "require",
  "unrequire",
]);

const FieldConditionTypeSchema = z.enum([
  "text-equals",
  "text-contains",
  "text-not-contains",
  "text-email",
  "text-url",
  "text-regex",
  "text-max-len",
  "text-min-len",
  "num-btw",
  "float-btw",
  "num-any",
  "float-any",
]);

const LogicalOperatorSchema = z.enum(["AND", "OR"]);

// base sub-schemas

const FieldConditionSchema = z.object({
  triggerType: FieldConditionTypeSchema,
  triggerArg1: z.string().max(500).optional(),
  triggerArg2: z.string().max(500).optional(),
});

const ValidationRuleSchema = z.object({
  condition: FieldConditionSchema,
  errorText: z.string().max(500).optional(),
});

const FieldOptionSchema = z.object({
  id: z.string().max(50),
  label: z.string().max(500),
});

const ConditionalActionSchema = z.object({
  id: z.string().max(50),
  type: ActionTypeSchema,
  targetBlockId: z.string().max(50),
});

const ConditionalTriggerSchema = z.object({
  id: z.string().max(50),
  fieldId: z.string().max(50),
  condition: FieldConditionSchema,
  operator: LogicalOperatorSchema.optional(),
});

const ConditionalLogicSchema = z.object({
  id: z.string(),
  triggers: z.array(ConditionalTriggerSchema),
  actions: z.array(ConditionalActionSchema),
});

// date range
const DateRangeSchema = z.object({
  from: z.number().optional(),
  to: z.number().optional(),
});

// form field
const FormFieldSchemaBase = z.object({
  id: z.string().max(50),
  type: FieldTypeSchema,
  label: z.string().max(500),
  description: z.string().max(5000).optional(),
  required: z.boolean(),
  options: z.array(FieldOptionSchema).optional(),
  page: z.number(),
});
const FormFieldSchema = FormFieldSchemaBase.extend({
  validation: ValidationRuleSchema.optional(),
  acceptedExtensions: z.array(z.string().max(10)).optional(),
  dateRange: DateRangeSchema.optional(),
});
export const FormRenderFieldSchema = FormFieldSchemaBase.extend({
  response: z.union([z.string().max(5000), z.array(z.string().max(5000))]),
});

// recipients + settings
export const RecipientConfigSchema = z.discriminatedUnion("recipientSelectionType", [
  z.object({
    recipientSelectionType: z.literal("all-orgs"),
    positions: z.array(z.string().max(500)).min(1),
  }),
  z.object({
    recipientSelectionType: z.literal("choose-branches"),
    branchIds: z.array(z.number()).min(1),
    positions: z.array(z.string().max(500)).min(1),
  }),
  z.object({
    recipientSelectionType: z.literal("choose-orgs"),
    orgIds: z.array(z.string().max(500)).min(1),
    positions: z.array(z.string().max(500)).min(1),
  }),
  z.object({
    recipientSelectionType: z.literal("none"),
  }),
]);

const DeadlineConfigSchema = z.discriminatedUnion("hasDeadline", [
  z.object({
    hasDeadline: z.literal(true),
    date: z.number(),
    allowLateSubmissions: z.boolean(),
  }),
  z.object({
    hasDeadline: z.literal(false),
  }),
]);

const FormSettingsSchema = z.object({
  published: z.boolean(),
  recipients: RecipientConfigSchema,
  deadline: DeadlineConfigSchema,
  sharedWith: z.array(z.email()),
});

// final form config
export const FormConfigSchema = z.object({
  title: z.string().max(500),
  description: z.string().max(5000).optional(),
  fields: z.array(FormFieldSchema),
  conditionalLogic: z.array(ConditionalLogicSchema).optional(),
  settings: FormSettingsSchema,
});

export type FormConfig = z.infer<typeof FormConfigSchema>;

/* =========================================
SUBMISSIONS
========================================= */

export const SubmissionCaseEventSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("needs-submission"),
  }),
  z.object({
    status: z.literal("needs-review"),
    responses: z.array(FormRenderFieldSchema),
  }),
  z.object({
    status: z.enum([
      "needs-clarification",
      "closed-approved",
      "closed-denied",
    ]),
    comment: z.string().max(5000).optional(),
  }),
  z.object({
    status: z.literal("custom"),
    customMessage: z.string(),
  }),
]);

export type SubmissionCaseEvent = z.infer<typeof SubmissionCaseEventSchema>;
