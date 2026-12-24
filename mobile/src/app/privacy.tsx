import { ScrollView } from "react-native";
import { DataNotice } from "@/components/DataNotice";

export default function Privacy() {
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ padding: 16 }}>
      <DataNotice />
    </ScrollView>
  );
}
