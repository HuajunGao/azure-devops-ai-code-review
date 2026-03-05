export async function fetchUserName(userId: string): Promise<string> {
  const response = await fetch(`https://example.com/users/${userId}`);
  if (!response.ok) {
    throw new Error('Failed to fetch user');
  }
  const data = await response.json();
  return String(data.name ?? '').toLowerCase();
}
