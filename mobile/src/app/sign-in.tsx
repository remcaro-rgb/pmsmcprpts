import * as Device from "expo-device";
import * as WebBrowser from "expo-web-browser";
import { useRef, useState, type ComponentProps, type ReactNode, type Ref } from "react";
import { Keyboard, StyleSheet, Switch, TextInput, View, type TextInputInstance, type TextInputProps } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MIN_PASSWORD } from "@web/form";
import { Wordmark } from "@/components/Icon";
import { Button, IconButton, Problem, T, TextAction } from "@/components/ui";
import * as server from "@/lib/server";
import { useSession } from "@/lib/session";
import { useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";

type Send = (call: Promise<server.Step | null>) => void;

/** Asks for the password and, when the server says so, for the authenticator app's code and for a
 * password of their own in place of a temporary one. */
export default function SignIn() {
  const t = useTexts();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const { signIn, ended, config } = useSession();
  const [step, setStep] = useState<server.Step | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function show(next: server.Step | null, problem: string | null = null) {
    setStep(next);
    setError(problem);
    setBusy(false);
  }
  const send: Send = async (call) => {
    Keyboard.dismiss(); // it covers the other ways in, under the button
    setBusy(true);
    setError(null);
    try {
      const left = await signIn(call);
      if (left) show(left); // else this screen goes away
    } catch (e) {
      const known = e instanceof server.ServerError;
      // 410: that step is over, so it starts again.
      show(known && e.status === 410 ? null : step, known ? e.message : t.signInErrors.unavailable);
    }
  };

  const problem = error ?? (step ? null : config?.sign_in === "oidc" ? t.appSignInOff : ended ? t.app.signedOutElsewhere : null);
  const form = { send, busy, problem: problem && <Problem text={problem} />, clear: () => setError(null) };
  return (
    <KeyboardAwareScrollView
      bottomOffset={96} // the button under the password stays in view, too
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[styles.page, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }]}
    >
      <View style={styles.brand}>
        <Wordmark color={c.accentText} height={48} />
        <T soft style={styles.center}>
          {t.tagline}
        </T>
      </View>
      <View style={styles.form}>
        {step?.next === "code" ? <Code {...form} step={step} /> : step ? <OwnPassword {...form} step={step} /> : <Password {...form} />}
        {step && <Link label={t.otherAccount} onPress={() => show(null)} disabled={busy} />}
      </View>
    </KeyboardAwareScrollView>
  );
}

type Form = { send: Send; busy: boolean; problem: ReactNode; clear: () => void };

function Password({ send, busy, problem }: Form) {
  const t = useTexts();
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const passwordRef = useRef<TextInputInstance>(null);
  const ready = !!login.trim() && !!password && !busy;
  const submit = () => ready && send(server.signIn(login.trim(), password, Device.modelName ?? Device.deviceName ?? ""));
  return (
    <>
      <Heading title={t.signInTitle} intro={t.signInIntro} />
      {problem}
      <Box
        value={login}
        onChangeText={setLogin}
        label={t.loginLabel}
        autoComplete="username"
        textContentType="username"
        keyboardType="email-address"
        returnKeyType="next"
        submitBehavior="submit"
        onSubmitEditing={() => passwordRef.current?.focus()}
        testID="login"
      />
      <Box
        ref={passwordRef}
        value={password}
        onChangeText={setPassword}
        label={t.passwordLabel}
        secret
        autoComplete="current-password"
        textContentType="password"
        returnKeyType="go"
        onSubmitEditing={submit}
        testID="password"
      />
      <Button label={busy ? t.signingIn : t.signInButton} busy={busy} disabled={!ready} onPress={submit} testID="sign-in" />
      <Link label={t.forgotPassword} onPress={() => WebBrowser.openBrowserAsync(`${server.SERVER}/login/forgot`)} />
    </>
  );
}

/** The second step with two-factor authentication: the app's code, or one of the recovery codes. */
function Code({ send, busy, problem, clear, step }: Form & { step: server.Step }) {
  const t = useTexts();
  const c = useColors();
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState("");
  const [lost, setLost] = useState(false);
  const ready = !!code.trim() && !busy;
  const submit = () => ready && send(server.sendCode(step, code, recovery && lost));
  return (
    <>
      <Heading title={t.codeTitle} intro={recovery ? t.recoveryIntro : t.codeIntro} />
      {problem}
      <Box
        key={String(recovery)}
        value={code}
        onChangeText={setCode}
        label={recovery ? t.recoveryCodeLabel : t.codeLabel}
        hint={recovery ? t.recoveryCodeHint : t.codeHint}
        {...(recovery
          ? { autoComplete: "off", maxLength: 40 }
          : { autoComplete: "one-time-code", textContentType: "oneTimeCode", keyboardType: "number-pad", maxLength: 10 })}
        autoFocus
        returnKeyType="go"
        onSubmitEditing={submit}
        testID="code"
      />
      {recovery && (
        <View style={styles.lost}>
          <T size="small" style={styles.fill}>
            {t.lostPhone}
          </T>
          <Switch value={lost} onValueChange={setLost} accessibilityLabel={t.lostPhone} trackColor={{ true: c.accent, false: c.control }} />
        </View>
      )}
      <Button label={busy ? t.signingIn : t.continue} busy={busy} disabled={!ready} onPress={submit} testID="continue" />
      <Link
        label={recovery ? t.useAppCode : t.useRecoveryCode}
        onPress={() => {
          setRecovery(!recovery);
          setCode("");
          clear();
        }}
      />
    </>
  );
}

function OwnPassword({ send, busy, problem, step }: Form & { step: server.Step }) {
  const t = useTexts();
  const [password, setPassword] = useState("");
  const ready = password.length >= MIN_PASSWORD && !busy;
  const submit = () => ready && send(server.choosePassword(step, password));
  return (
    <>
      <Heading title={t.choosePasswordTitle} intro={t.firstPasswordIntro(step.email)} />
      {problem}
      <Box
        value={password}
        onChangeText={setPassword}
        label={t.newPassword}
        hint={t.passwordHint(MIN_PASSWORD)}
        secret
        autoComplete="new-password"
        textContentType="newPassword"
        autoFocus
        returnKeyType="go"
        onSubmitEditing={submit}
        testID="new-password"
      />
      <Button label={busy ? t.savingPassword : t.savePassword} busy={busy} disabled={!ready} onPress={submit} testID="save-password" />
    </>
  );
}

function Heading({ title, intro }: { title: string; intro: string }) {
  return (
    <>
      <T size="title">{title}</T>
      <T size="small" soft>
        {intro}
      </T>
    </>
  );
}

function Link(props: ComponentProps<typeof TextAction>) {
  return (
    <View style={styles.link}>
      <TextAction {...props} />
    </View>
  );
}

/** A box to type in, with its label inside; a `secret` one has a button to see what was typed. */
function Box({ label, hint, secret = false, ...props }: TextInputProps & { ref?: Ref<TextInputInstance>; label: string; hint?: string; secret?: boolean }) {
  const t = useTexts();
  const c = useColors();
  const [shown, setShown] = useState(false);
  return (
    <View style={styles.field}>
      <View style={[styles.box, { backgroundColor: c.card, borderColor: c.border }]}>
        <TextInput
          placeholder={label}
          accessibilityLabel={label}
          accessibilityHint={hint}
          placeholderTextColor={c.faint}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry={secret && !shown}
          {...props}
          style={[styles.input, { color: c.text }]}
        />
        {secret && <IconButton icon={shown ? "eyeOff" : "eye"} label={shown ? t.hidePassword : t.showPassword} onPress={() => setShown(!shown)} />}
      </View>
      {!!hint && (
        <T size="small" soft style={styles.hint}>
          {hint}
        </T>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { textAlign: "center" },
  page: { flexGrow: 1, justifyContent: "center", paddingHorizontal: 24, gap: 40 },
  brand: { alignItems: "center", gap: 12, paddingHorizontal: 16 },
  form: { gap: 14 },
  field: { gap: 6 },
  hint: { paddingHorizontal: 14 },
  link: { alignItems: "center" },
  lost: { flexDirection: "row", alignItems: "center", gap: 12 },
  box: { flexDirection: "row", alignItems: "center", borderWidth: 1, borderRadius: 14, borderCurve: "continuous" },
  input: { flex: 1, fontSize: 16, minHeight: 50, paddingHorizontal: 14 },
});
