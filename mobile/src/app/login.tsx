import { useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Button, colors, styles as ui } from "@/components/ui";
import { useApp } from "@/state/AppProvider";

export default function LoginScreen() {
  const { settings, signIn } = useApp();
  const [apiUrl, setApiUrl] = useState(settings?.apiBaseUrl ?? "");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await signIn(apiUrl, password);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={styles.screen}>
      {/* Android draws edge-to-edge, so the window no longer resizes for the keyboard: avoid it on both platforms. */}
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : "height"} style={styles.flex}>
        <ScrollView contentContainerStyle={styles.center} keyboardShouldPersistTaps="handled">
        <View style={styles.form}>
          <Text style={styles.title}>Device Sync</Text>
          <Text style={ui.muted}>Sign in with the shared password to register this device.</Text>

          <Text style={styles.label}>Server URL</Text>
          <TextInput
            accessibilityLabel="Server URL"
            value={apiUrl}
            onChangeText={setApiUrl}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            style={styles.input}
          />

          <Text style={styles.label}>Password</Text>
          <TextInput
            accessibilityLabel="Password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            onSubmitEditing={() => password && void submit()}
            style={styles.input}
          />

          {error && (
            <Text accessibilityRole="alert" style={ui.error}>
              {error}
            </Text>
          )}
          <Button title={busy ? "Signing in…" : "Sign in"} onPress={submit} disabled={busy || !password || !apiUrl} />
        </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  flex: { flex: 1 },
  center: { flexGrow: 1, justifyContent: "center", padding: 24 },
  form: { gap: 10, backgroundColor: colors.card, padding: 20, borderRadius: 12, borderWidth: 1, borderColor: colors.border },
  title: { fontSize: 26, fontWeight: "700", color: colors.text },
  label: { marginTop: 6, fontWeight: "600", color: colors.text },
  input: { borderWidth: 1, borderColor: "#b8c2cc", borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16, color: colors.text },
});
