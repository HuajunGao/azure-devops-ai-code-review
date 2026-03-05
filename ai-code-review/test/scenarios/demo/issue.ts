export async function fetchUserName(userId: string): Promise<string> {
  const response = await fetch(`https://example.com/users/${userId}`);
  const data = await response.json();
  return data.name.toLowerCase();
}
