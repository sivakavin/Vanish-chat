import ChatApp from "../../chat-app";

export default async function RoomPage({ params }) {
  const { roomId } = await params;
  return <ChatApp initialRoomId={roomId} />;
}
