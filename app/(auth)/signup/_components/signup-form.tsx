"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Check } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import {
  type DefaultValues,
  type UseFormReturn,
  useForm,
  useWatch,
} from "react-hook-form";
import { toast } from "sonner";

import { signUpAction } from "@/lib/api/auth";
import { isValidPlanId } from "@/lib/billing/plans";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { NdaConsent } from "@/app/(auth)/_components/nda-consent";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { RequiredLegend } from "@/components/ui/required-legend";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import {
  ACADEMIC_INSTITUTIONS,
  getAcademicInstitutionLabel,
} from "@/lib/profile/institutions";
import {
  LEGAL_SPECIALIZATIONS,
  getLegalSpecializationLabel,
} from "@/lib/profile/specializations";
import { cn } from "@/lib/utils";
import {
  signupSchema,
  signupStep1Schema,
  signupStep2Schema,
  type SignupInput,
} from "@/lib/validators/auth";

type Step = 1 | 2 | 3;

const HEBREW_MONTHS = [
  "ינואר",
  "פברואר",
  "מרץ",
  "אפריל",
  "מאי",
  "יוני",
  "יולי",
  "אוגוסט",
  "ספטמבר",
  "אוקטובר",
  "נובמבר",
  "דצמבר",
];

const STEP_FIELDS = {
  1: ["email", "password", "confirmPassword"] as const,
  2: ["full_name", "phone", "gender", "birth_date"] as const,
  // Slice 13 follow-up — academic_institution + legal_specialization
  // moved from step 2 to step 3 per PM. They sit between the exam-date
  // dual-Select and the terms checkbox in the visual order.
  3: [
    "exam_date_planned",
    "academic_institution",
    "legal_specialization",
    "terms_accepted",
  ] as const,
};

// Birth-year range for the year dropdown. Lower bound 1940 mirrors the
// previous Calendar's startMonth; upper bound enforces the 18+ rule (the
// Zod schema does the strict comparison — this just keeps invalid years
// out of the UI). Computed once at module load; staleness across a year
// boundary self-corrects on the next deploy / hard refresh, acceptable
// trade-off vs. the complexity of recomputing per-render.
const MIN_BIRTH_YEAR = 1940;
const MAX_BIRTH_YEAR = new Date().getFullYear() - 18;
const yearOptions = Array.from(
  { length: MAX_BIRTH_YEAR - MIN_BIRTH_YEAR + 1 },
  (_, i) => MAX_BIRTH_YEAR - i
);

/** Days in a calendar month. month is 1-indexed (1=Jan, 12=Dec). Trick:
 *  new Date(year, month, 0) returns the LAST day of (month-1) in JS's
 *  0-indexed month convention, which equals the last day of the
 *  1-indexed `month` we passed in. Used to truncate the day Select when
 *  the user changes year/month and the previous day is now invalid
 *  (e.g., Feb 30 → Feb 28/29 on month switch, Feb 29 in a leap year →
 *  Feb 28 on year switch). */
function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

/** Returns true if a thrown value is the NEXT_REDIRECT marker. Server Actions
 *  signal redirects by throwing this; we let it propagate to Next instead of
 *  surfacing a toast. */
function isNextRedirect(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "digest" in err &&
    typeof (err as { digest?: unknown }).digest === "string" &&
    (err as { digest: string }).digest.startsWith("NEXT_REDIRECT")
  );
}

// =============================================================================
// Step indicator
// =============================================================================

function StepIndicator({ current }: { current: Step }) {
  return (
    <div
      className="mb-6 flex items-center justify-center gap-1"
      role="progressbar"
      aria-valuenow={current}
      aria-valuemin={1}
      aria-valuemax={3}
      aria-label={`שלב ${current} מתוך 3`}
    >
      {([1, 2, 3] as const).map((n, i) => {
        const done = n < current;
        const active = n === current;
        return (
          <div key={n} className="flex items-center">
            {/* Done is gold, current is navy-outlined, ahead is quiet. The
                completed steps carrying the brand accent makes progress read
                as something earned rather than as three identical dots. */}
            <div
              className={cn(
                "flex h-9 w-9 items-center justify-center rounded-full text-sm font-semibold transition-colors",
                done &&
                  "bg-[var(--color-gold)] text-[var(--color-navy-ink)] shadow-[0_2px_8px_-2px_rgba(201,161,73,0.6)]",
                active &&
                  "border-2 border-[var(--color-navy)] bg-white text-[var(--color-navy)]",
                !done &&
                  !active &&
                  "bg-[var(--color-line)] text-[var(--color-ink-muted)]"
              )}
              aria-hidden
            >
              {done ? <Check className="h-4 w-4" /> : n}
            </div>
            {i < 2 && (
              <div
                className={cn(
                  "mx-1.5 h-0.5 w-10 rounded-full",
                  done ? "bg-[var(--color-gold)]" : "bg-[var(--color-line)]"
                )}
                aria-hidden
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

// =============================================================================
// Main form
// =============================================================================

export default function SignupForm() {
  const [step, setStep] = useState<Step>(1);
  const [submitting, setSubmitting] = useState(false);
  const [oauthSubmitting, setOauthSubmitting] = useState(false);

  // Slice 16 / Phase L4 — landing pricing CTA passes `?plan=plan_3m`
  // or `?plan=plan_6m`. We forward it to signUpAction as a separate
  // context arg so verifyOtpAction can route the user to
  // /checkout?plan=… instead of the generic /pricing fallback once
  // the OTP clears. Tampered / unknown values are filtered out by
  // `isValidPlanId`; missing → undefined → no special routing.
  const searchParams = useSearchParams();
  const intendedPlan = useMemo(() => {
    const raw = searchParams.get("plan");
    return isValidPlanId(raw) ? raw : undefined;
  }, [searchParams]);

  // Local mirrors for the month/year selects on step 3. Combined into a
  // YYYY-MM-01 string and pushed into the form when both are set.
  const [examMonth, setExamMonth] = useState<string>("");
  const [examYear, setExamYear] = useState<string>("");

  // gender is initialized to "" (not undefined) so the form is controlled
  // from first render — same string the RadioGroup sees via field.value ?? "".
  // The cast is necessary because SignupInput["gender"] is a strict enum;
  // Zod still rejects "" on submit (z.enum's allowlist), which is the
  // intended UX (user must pick one before submit).
  // terms_accepted stays undefined — Zod requires literal(true), so undefined
  // and false both fail submit; the controlled state question doesn't apply
  // to a Checkbox the same way.
  const defaultValues = {
    email: "",
    password: "",
    confirmPassword: "",
    full_name: "",
    phone: "",
    gender: "",
    birth_date: "",
    // Slice 13 — initialized to "" (not undefined) so the controlled
    // <Select> binds cleanly from first render. Zod's enum still
    // rejects "" on submit; the user must pick one of the listed ids.
    academic_institution: "",
    legal_specialization: "",
    exam_date_planned: null,
  } as unknown as DefaultValues<SignupInput>;

  const form = useForm<SignupInput>({
    resolver: zodResolver(signupSchema),
    mode: "onTouched",
    shouldUnregister: false,
    defaultValues,
  });

  // useWatch (rather than form.watch) so React Compiler can safely memoize
  // the disabled-button computation below.
  const termsAccepted = useWatch({
    control: form.control,
    name: "terms_accepted",
  });
  // The submit button waits for BOTH consents — the agreement's appendix
  // requires that the continue control stay inert until each box is ticked.
  const ndaAccepted = useWatch({
    control: form.control,
    name: "nda_accepted",
  });

  // Sync month + year selects → exam_date_planned form field (YYYY-MM-01 or null).
  useEffect(() => {
    const value =
      examMonth && examYear ? `${examYear}-${examMonth}-01` : null;
    form.setValue("exam_date_planned", value, { shouldValidate: false });
  }, [examMonth, examYear, form]);

  /** Validates the current step using the dedicated per-step schema (which
   *  carries any cross-field refines), pushes errors onto the form, and
   *  advances on success. */
  async function handleNext() {
    if (step === 1) {
      const result = signupStep1Schema.safeParse({
        email: form.getValues("email"),
        password: form.getValues("password"),
        confirmPassword: form.getValues("confirmPassword"),
      });
      form.clearErrors([...STEP_FIELDS[1]]);
      if (!result.success) {
        for (const issue of result.error.issues) {
          const path = issue.path[0];
          if (
            path === "email" ||
            path === "password" ||
            path === "confirmPassword"
          ) {
            form.setError(path, { message: issue.message });
          }
        }
        return;
      }
      setStep(2);
      return;
    }
    if (step === 2) {
      const result = signupStep2Schema.safeParse({
        full_name: form.getValues("full_name"),
        phone: form.getValues("phone"),
        gender: form.getValues("gender"),
        birth_date: form.getValues("birth_date"),
      });
      form.clearErrors([...STEP_FIELDS[2]]);
      if (!result.success) {
        for (const issue of result.error.issues) {
          const path = issue.path[0];
          if (
            path === "full_name" ||
            path === "phone" ||
            path === "gender" ||
            path === "birth_date"
          ) {
            form.setError(path, { message: issue.message });
          }
        }
        return;
      }
      setStep(3);
    }
  }

  function handleBack() {
    if (step > 1) setStep((step - 1) as Step);
  }

  async function onSubmit(values: SignupInput) {
    setSubmitting(true);
    try {
      const result = await signUpAction(values, { intendedPlan });
      // Server Action either redirects (success — throws NEXT_REDIRECT) or
      // returns { ok: false, error }. The redirect path doesn't reach here.
      if (result?.ok === false) {
        toast.error(result.error);
        setSubmitting(false);
      }
    } catch (err) {
      if (!isNextRedirect(err)) {
        toast.error("אירעה שגיאה. נסה שוב");
        setSubmitting(false);
      }
      // NEXT_REDIRECT: let it bubble up so Next handles the navigation.
      throw err;
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2 text-center">
        <CardTitle>הרשמה לבר-דין</CardTitle>
        <p className="text-sm text-[var(--color-ink-dim)]">
          שלוש דקות, ואתם בפנים
        </p>
      </CardHeader>
      <CardContent>
        <StepIndicator current={step} />

        <Form {...form}>
          <form
            onSubmit={form.handleSubmit(onSubmit)}
            className="space-y-4"
            noValidate
          >
            {/* One legend for the whole wizard rather than one per step: the
                convention is the same on all three, and repeating it would
                just be three lines of the same sentence. */}
            <RequiredLegend />
            {step === 1 && <Step1 form={form} />}
            {step === 2 && <Step2 form={form} />}
            {step === 3 && (
              <Step3
                form={form}
                examMonth={examMonth}
                setExamMonth={setExamMonth}
                examYear={examYear}
                setExamYear={setExamYear}
              />
            )}

            <div className="flex items-center gap-2 pt-2">
              {step > 1 && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleBack}
                  disabled={submitting}
                >
                  חזרה
                </Button>
              )}
              {step < 3 ? (
                <Button
                  type="button"
                  className="ms-auto"
                  onClick={handleNext}
                >
                  המשך
                </Button>
              ) : (
                <Button
                  type="submit"
                  className="ms-auto"
                  disabled={submitting || termsAccepted !== true || ndaAccepted !== true}
                >
                  {submitting ? "שולח..." : "הרשם"}
                </Button>
              )}
            </div>
          </form>
        </Form>

        {step === 1 && (
          <>
            <Separator className="my-6" />
            <Button
              type="button"
              variant="outline"
              className="w-full"
              disabled={oauthSubmitting}
              onClick={() => {
                // Navigate to the /auth/google Route Handler, which calls
                // signInWithOAuth server-side and returns
                // NextResponse.redirect with the PKCE verifier cookie
                // attached. Server Actions delivered Set-Cookie unreliably
                // in Vercel production; a same-origin Route Handler
                // redirect is the reliable path.
                setOauthSubmitting(true);
                window.location.href = "/auth/google";
              }}
            >
              {oauthSubmitting ? "מעביר ל-Google..." : "המשך עם Google"}
            </Button>
            <p className="mt-4 text-center text-sm text-muted-foreground">
              כבר יש לך חשבון?{" "}
              <Link
                href="/login"
                className="text-primary hover:underline"
              >
                התחבר
              </Link>
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}

// =============================================================================
// Step 1 — credentials
// =============================================================================

function Step1({ form }: { form: UseFormReturn<SignupInput> }) {
  return (
    <>
      <FormField
        control={form.control}
        name="email"
        render={({ field }) => (
          <FormItem>
            <FormLabel required>אימייל</FormLabel>
            <FormControl>
              <Input
                type="email"
                inputMode="email"
                autoComplete="email"
                dir="ltr"
                {...field}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="password"
        render={({ field }) => (
          <FormItem>
            <FormLabel required>סיסמה</FormLabel>
            <FormControl>
              <Input
                type="password"
                autoComplete="new-password"
                dir="ltr"
                {...field}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="confirmPassword"
        render={({ field }) => (
          <FormItem>
            <FormLabel required>אישור סיסמה</FormLabel>
            <FormControl>
              <Input
                type="password"
                autoComplete="new-password"
                dir="ltr"
                {...field}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

    </>
  );
}

// =============================================================================
// Step 2 — personal details
// =============================================================================

function Step2({
  form,
}: {
  form: UseFormReturn<SignupInput>;
}) {
  return (
    <>
      <FormField
        control={form.control}
        name="full_name"
        render={({ field }) => (
          <FormItem>
            <FormLabel required>שם מלא</FormLabel>
            <FormControl>
              <Input autoComplete="name" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="phone"
        render={({ field }) => (
          <FormItem>
            <FormLabel required>מספר טלפון</FormLabel>
            <FormControl>
              <Input
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                dir="ltr"
                {...field}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="gender"
        render={({ field }) => (
          <FormItem>
            <FormLabel required>מגדר</FormLabel>
            <FormControl>
              {/* TODO(slice-7): RadioGroupItem fires Base UI's "uncontrolled →
                  controlled value state" warning on first gender selection
                  even with value={field.value ?? ""} on the RadioGroup. The
                  warning originates inside each Radio.Root's internal
                  useControlled (see node_modules/@base-ui/utils/esm/useControlled.js).
                  Non-blocking — flow completes correctly. Resolution candidates:
                  pass an explicit defaultValue="" to RadioGroup, refactor to a
                  custom Radio that reads the group context's controlled value,
                  or upstream a Base UI fix. */}
              <RadioGroup
                value={field.value ?? ""}
                onValueChange={field.onChange}
                className="grid grid-cols-2 gap-2"
              >
                {(
                  [
                    { value: "male", label: "זכר" },
                    { value: "female", label: "נקבה" },
                    { value: "other", label: "אחר" },
                    { value: "prefer_not_to_say", label: "מעדיף לא לציין" },
                  ] as const
                ).map((opt) => {
                  const id = `gender-${opt.value}`;
                  return (
                    <div
                      key={opt.value}
                      className="flex items-center gap-2 rounded-md border p-2 has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-primary/5"
                    >
                      <RadioGroupItem value={opt.value} id={id} />
                      <Label
                        htmlFor={id}
                        className="flex-1 cursor-pointer text-sm font-normal"
                      >
                        {opt.label}
                      </Label>
                    </div>
                  );
                })}
              </RadioGroup>
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="birth_date"
        render={({ field }) => (
          <FormItem>
            <FormLabel required>תאריך לידה</FormLabel>
            <BirthDateSelects
              value={field.value ?? ""}
              onChange={field.onChange}
            />
            <FormMessage />
          </FormItem>
        )}
      />

    </>
  );
}

// =============================================================================
// Step 3 — exam date + institution + specialization + terms
// =============================================================================

function Step3({
  form,
  examMonth,
  setExamMonth,
  examYear,
  setExamYear,
}: {
  form: UseFormReturn<SignupInput>;
  examMonth: string;
  setExamMonth: (v: string) => void;
  examYear: string;
  setExamYear: (v: string) => void;
}) {
  // Year options for exam_date_planned — current year + next 3. Named
  // examYearOptions to avoid colliding with the module-level birth-year
  // `yearOptions` const used by Step2's birth_date FormField.
  const currentYear = new Date().getFullYear();
  const examYearOptions = [
    currentYear,
    currentYear + 1,
    currentYear + 2,
    currentYear + 3,
  ];

  return (
    <>
      <FormField
        control={form.control}
        name="exam_date_planned"
        render={() => (
          <FormItem>
            <FormLabel>מועד בחינה הקרוב (אופציונלי)</FormLabel>
            <div className="flex gap-2">
              <Select
                value={examMonth}
                onValueChange={(v) => setExamMonth(v ?? "")}
              >
                <SelectTrigger className="flex-1">
                  <SelectValue placeholder="חודש" />
                </SelectTrigger>
                <SelectContent>
                  {HEBREW_MONTHS.map((m, i) => (
                    <SelectItem
                      key={m}
                      value={String(i + 1).padStart(2, "0")}
                    >
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={examYear}
                onValueChange={(v) => setExamYear(v ?? "")}
              >
                <SelectTrigger className="flex-1">
                  <SelectValue placeholder="שנה" />
                </SelectTrigger>
                <SelectContent>
                  {examYearOptions.map((y) => (
                    <SelectItem key={y} value={String(y)}>
                      {y}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <FormMessage />
          </FormItem>
        )}
      />

      {/* Slice 13 follow-up — academic institution + legal specialization
          live on STEP 3, between exam_date_planned and terms_accepted.
          Both REQUIRED (no "אופציונלי" in the label).

          Bug 1 fix — <SelectContent> widens to fit the longest label
          (`w-auto`) with a minimum that matches the trigger
          (`min-w-(--anchor-width)`) and a cap to keep the panel
          sensible at narrow viewports.

          Bug 2 fix — <SelectValue> is given a render-function child
          that resolves the stored id to its Hebrew label so the
          trigger displays e.g. "דיני משפחה" instead of "family_law".
          Falls back to the raw value if the id isn't in the list
          (defensive — shouldn't happen given the closed enum). */}
      <FormField
        control={form.control}
        name="academic_institution"
        render={({ field }) => (
          <FormItem>
            <FormLabel required>מוסד אקדמי</FormLabel>
            <FormControl>
              <Select
                value={field.value ?? ""}
                onValueChange={field.onChange}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="בחר/י מוסד">
                    {(value: unknown) =>
                      typeof value === "string" && value
                        ? (getAcademicInstitutionLabel(value) ?? value)
                        : null
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent className="w-auto min-w-(--anchor-width) max-w-[min(440px,calc(100vw-2rem))]">
                  {ACADEMIC_INSTITUTIONS.map((inst) => (
                    <SelectItem key={inst.id} value={inst.id}>
                      {inst.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="legal_specialization"
        render={({ field }) => (
          <FormItem>
            <FormLabel required>תחום התמחות</FormLabel>
            <FormControl>
              <Select
                value={field.value ?? ""}
                onValueChange={field.onChange}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="בחר/י תחום">
                    {(value: unknown) =>
                      typeof value === "string" && value
                        ? (getLegalSpecializationLabel(value) ?? value)
                        : null
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent className="w-auto min-w-(--anchor-width) max-w-[min(440px,calc(100vw-2rem))]">
                  {LEGAL_SPECIALIZATIONS.map((spec) => (
                    <SelectItem key={spec.id} value={spec.id}>
                      {spec.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="terms_accepted"
        render={({ field }) => (
          <FormItem>
            <FormControl>
              <div className="flex items-start gap-2">
                <Checkbox
                  id="terms_accepted"
                  checked={field.value ?? false}
                  onCheckedChange={(v) => field.onChange(v === true)}
                  className="mt-0.5"
                />
                <Label
                  htmlFor="terms_accepted"
                  className="cursor-pointer text-sm font-normal leading-snug"
                >
                  קראתי ואני מסכים/ה ל
                  <Link
                    href="/terms"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary hover:underline"
                  >
                    תקנון
                  </Link>{" "}
                  ול
                  <Link
                    href="/privacy"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary hover:underline"
                  >
                    מדיניות הפרטיות
                  </Link>
                  {/* Mandatory like the fields above it — Zod requires
                      literal(true), so an unticked box fails submit. */}
                  <span aria-hidden className="ms-0.5 text-destructive">
                    *
                  </span>
                </Label>
              </div>
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      {/* The NDA's own consent, directly under the תקנון box — the agreement
          requires two separate boxes and forbids merging them. */}
      <FormField
        control={form.control}
        name="nda_accepted"
        render={({ field }) => (
          <FormItem>
            <FormControl>
              <NdaConsent
                id="nda_accepted"
                checked={field.value === true}
                onCheckedChange={field.onChange}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </>
  );
}

// =============================================================================
// Birth-date 3-Select sub-component
// =============================================================================

/**
 * Three-Select date picker (year / month / day) backed by local state per
 * part. Commits to the parent form's birth_date field as "YYYY-MM-DD" only
 * when all three parts are set; otherwise commits "" so partial selections
 * don't trip the schema regex on submit. Validation timing is handled by
 * react-hook-form's mode setting on the parent form — this component does
 * NOT call form.trigger.
 *
 * Day truncation: when the user changes year or month and the previously-
 * selected day exceeds the new month's max (Feb 29 in a leap year →
 * non-leap, Jan 31 → April 30), the day is truncated before commit.
 */
function BirthDateSelects({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const initialParts = value.split("-");
  const [yearPart, setYearPart] = useState<string>(initialParts[0] ?? "");
  const [monthPart, setMonthPart] = useState<string>(initialParts[1] ?? "");
  const [dayPart, setDayPart] = useState<string>(initialParts[2] ?? "");

  function commitIfComplete(y: string, m: string, d: string) {
    if (y && m && d) {
      onChange(`${y}-${m}-${d}`);
    } else {
      onChange("");
    }
  }

  const dayCount =
    yearPart && monthPart
      ? daysInMonth(parseInt(yearPart, 10), parseInt(monthPart, 10))
      : 31;
  const dayOptions = Array.from({ length: dayCount }, (_, i) =>
    String(i + 1).padStart(2, "0")
  );

  return (
    <div className="flex gap-2">
      <Select
        value={yearPart}
        onValueChange={(raw) => {
          const y = raw ?? "";
          setYearPart(y);
          let newDay = dayPart;
          if (y && monthPart && newDay) {
            const maxDay = daysInMonth(
              parseInt(y, 10),
              parseInt(monthPart, 10)
            );
            if (parseInt(newDay, 10) > maxDay) {
              newDay = String(maxDay).padStart(2, "0");
              setDayPart(newDay);
            }
          }
          commitIfComplete(y, monthPart, newDay);
        }}
      >
        <SelectTrigger className="flex-1">
          <SelectValue placeholder="שנה" />
        </SelectTrigger>
        <SelectContent>
          {yearOptions.map((y) => (
            <SelectItem key={y} value={String(y)}>
              {y}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value={monthPart}
        onValueChange={(raw) => {
          const m = raw ?? "";
          setMonthPart(m);
          let newDay = dayPart;
          if (yearPart && m && newDay) {
            const maxDay = daysInMonth(
              parseInt(yearPart, 10),
              parseInt(m, 10)
            );
            if (parseInt(newDay, 10) > maxDay) {
              newDay = String(maxDay).padStart(2, "0");
              setDayPart(newDay);
            }
          }
          commitIfComplete(yearPart, m, newDay);
        }}
      >
        <SelectTrigger className="flex-1">
          <SelectValue placeholder="חודש" />
        </SelectTrigger>
        <SelectContent>
          {HEBREW_MONTHS.map((m, i) => (
            <SelectItem key={m} value={String(i + 1).padStart(2, "0")}>
              {m}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value={dayPart}
        onValueChange={(raw) => {
          const d = raw ?? "";
          setDayPart(d);
          commitIfComplete(yearPart, monthPart, d);
        }}
      >
        <SelectTrigger className="flex-1">
          <SelectValue placeholder="יום" />
        </SelectTrigger>
        <SelectContent>
          {dayOptions.map((d) => (
            <SelectItem key={d} value={d}>
              {parseInt(d, 10)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
