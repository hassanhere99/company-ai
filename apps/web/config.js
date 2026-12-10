// Where to log in. Not secrets: the issuer URL and the public client's id. A public client has no
// secret, which is why it must use PKCE. Edit these if Keycloak runs elsewhere.
export const config = {
  issuer: 'http://localhost:8080/realms/acme',
  clientId: 'company-ai-web',
};
