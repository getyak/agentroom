import type { FriendsState } from "./Friends";
import type { SocialProfile } from "./SocialProfile";

export function getProfileAccountStatus(state?: FriendsState | null, unavailable = false) {
  if (unavailable) return "offline";
  if (!state) return "loading";
  if (!state.enabled) return "unconfigured";
  if (state.auth?.signedIn && state.profile) return "signed-in";
  if (!state.auth?.required) return "legacy";
  if (!state.auth.available && !state.auth.providers?.length) return "login-unavailable";
  return state.sessionExpired ? "expired" : "signed-out";
}

export function previewSocialProfile(profile: SocialProfile, published: readonly { name: string }[], audience: "visitor" | "friend"): SocialProfile {
  const { person, bio, counts, presencePreference } = profile;
  const agents = profile.agents.map(({ name, description, sample, cardToken, portrait }) =>
    ({ name, description, sample, ...(cardToken && { cardToken }), ...(portrait && { portrait }) }));
  const friend = audience === "friend";
  return {
    person, bio, counts, agents, following: false, followsYou: false, canMessage: friend,
    ...(friend && { friendAgents: published.map(agent => agent.name).filter(name => !agents.some(agent => agent.name === name)) }),
    ...(friend && presencePreference && presencePreference !== "hidden" && { presence: presencePreference }),
  };
}
