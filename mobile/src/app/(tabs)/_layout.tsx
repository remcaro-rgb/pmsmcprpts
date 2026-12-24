import { NativeTabs } from "expo-router/native-tabs";
import { Platform } from "react-native";
import { useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";

const { Icon, Label } = NativeTabs.Trigger;

// The screens keep clear of the iPhone's tab bar themselves (lib/insets.ts).
const own = Platform.OS === "ios";

export default function Tabs() {
  const { tabs } = useTexts().app;
  const c = useColors();
  return (
    <NativeTabs
      tintColor={c.accentText}
      backgroundColor={c.card}
      indicatorColor={c.accentSoft}
      iconColor={{ default: c.faint, selected: c.accentText }}
      labelVisibilityMode="labeled"
      labelStyle={{ default: { color: c.faint }, selected: { color: c.accentText } }}
    >
      <NativeTabs.Trigger name="index" disableAutomaticContentInsets={own}>
        <Icon sf={{ default: "house", selected: "house.fill" }} md="home" />
        <Label>{tabs.home}</Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="chats" disableAutomaticContentInsets={own}>
        <Icon sf={{ default: "bubble.left.and.bubble.right", selected: "bubble.left.and.bubble.right.fill" }} md="chat" />
        <Label>{tabs.chats}</Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="reports" disableAutomaticContentInsets={own}>
        <Icon sf={{ default: "doc.text", selected: "doc.text.fill" }} md="description" />
        <Label>{tabs.reports}</Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="account" disableAutomaticContentInsets={own}>
        <Icon sf={{ default: "person.crop.circle", selected: "person.crop.circle.fill" }} md="account_circle" />
        <Label>{tabs.account}</Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
