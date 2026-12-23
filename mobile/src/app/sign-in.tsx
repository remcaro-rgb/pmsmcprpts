import { useRef, useState } from "react";
import { ScrollView, StyleSheet, TextInput, View, type TextInputInstance } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Wordmark } from "@/components/Icon";
import { Button, IconButton, Problem, T } from "@/components/ui";
import { ServerError } from "@/lib/server";
import { useSession } from "@/lib/session";
import { useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";

export default function SignIn() {
  const t = useTexts();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const { signIn, ended, config } = useSession();
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const passwordRef = useRef<TextInputInstance>(null);
  const field = [styles.field, { backgroundColor: c.card, borderColor: c.border }];
  const input = [styles.input, { color: c.text }];

  async function submit() {
    if (busy || !login.trim() || !password) return;
    setBusy(true);
    setError(null);
    try {
      await signIn(login.trim(), password);
    } catch (e) {
      setError(e instanceof ServerError ? e.message : t.signInErrors.unavailable);
      setBusy(false);
    }
  }

  const problem = error ?? (config?.sign_in === "oidc" ? t.appSignInOff : ended ? t.app.signedOutElsewhere : null);
  return (
    <KeyboardAvoidingView behavior="padding" style={styles.fill}>
      <ScrollView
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
          <T size="title">{t.signInTitle}</T>
          <T size="small" soft>
            {t.signInIntro}
          </T>
          {problem && <Problem text={problem} />}
          <View style={field}>
            <TextInput
              value={login}
              onChangeText={setLogin}
              placeholder={t.loginLabel}
              accessibilityLabel={t.loginLabel}
              placeholderTextColor={c.faint}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="username"
              textContentType="username"
              keyboardType="email-address"
              returnKeyType="next"
              submitBehavior="submit"
              onSubmitEditing={() => passwordRef.current?.focus()}
              style={input}
              testID="login"
            />
          </View>
          <View style={field}>
            <TextInput
              ref={passwordRef}
              value={password}
              onChangeText={setPassword}
              placeholder={t.passwordLabel}
              accessibilityLabel={t.passwordLabel}
              placeholderTextColor={c.faint}
              secureTextEntry={!shown}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="current-password"
              textContentType="password"
              returnKeyType="go"
              onSubmitEditing={submit}
              style={input}
              testID="password"
            />
            <IconButton icon={shown ? "eyeOff" : "eye"} label={shown ? t.hidePassword : t.showPassword} onPress={() => setShown(!shown)} />
          </View>
          <Button label={busy ? t.signingIn : t.signInButton} busy={busy} disabled={!login.trim() || !password} onPress={submit} testID="sign-in" />
          <T size="small" soft style={styles.center}>
            {t.forgotPassword}
          </T>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { textAlign: "center" },
  page: { flexGrow: 1, justifyContent: "center", paddingHorizontal: 24, gap: 40 },
  brand: { alignItems: "center", gap: 12, paddingHorizontal: 16 },
  form: { gap: 14 },
  field: { flexDirection: "row", alignItems: "center", borderWidth: 1, borderRadius: 14, borderCurve: "continuous" },
  input: { flex: 1, fontSize: 16, minHeight: 50, paddingHorizontal: 14 },
});
