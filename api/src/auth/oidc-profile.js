function claimString(claims, name) {
  const value = claims?.[name];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

export function extractOidcProfile(claims) {
  const displayName = claimString(claims, 'name') ||
    [claimString(claims, 'given_name'), claimString(claims, 'family_name')].filter(Boolean).join(' ') ||
    null;
  const email = claimString(claims, 'email')?.toLowerCase() || null;
  const emailVerified = Boolean(email && claims?.email_verified === true);

  return { displayName, email, emailVerified };
}

export function mergeOidcProfiles(idTokenClaims, userInfoClaims) {
  const idTokenProfile = extractOidcProfile(idTokenClaims);
  const userInfoProfile = extractOidcProfile(userInfoClaims);

  const displayName = userInfoProfile.displayName || idTokenProfile.displayName;
  const emailProfile = userInfoProfile.email ? userInfoProfile : idTokenProfile;
  const emailVerified = userInfoProfile.email
    ? userInfoProfile.emailVerified ||
      (typeof userInfoClaims?.email_verified !== 'boolean' &&
        userInfoProfile.email === idTokenProfile.email &&
        idTokenProfile.emailVerified)
    : idTokenProfile.emailVerified;

  return {
    displayName,
    email: emailProfile.email,
    emailVerified: Boolean(emailProfile.email && emailVerified)
  };
}
