import "./globals.css";

export const metadata = {
  title: "Vanish Chat — private chat, nothing saved",
  description:
    "Create a private 1-to-1 chat, share the link or code, and everything is deleted when the chat ends. No sign-up, no history.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
