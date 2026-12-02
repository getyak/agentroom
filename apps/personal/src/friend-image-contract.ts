export const friendImageLimit = 512 * 1024;
export const friendImageBodyLimit = Math.ceil(friendImageLimit / 3) * 4 + 32 * 1024;

export type FriendImageDescriptor = { contentType: "image/jpeg"; width: number; height: number; bytes: number };
