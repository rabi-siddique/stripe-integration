export const requireEnv = (env: NodeJS.ProcessEnv, name: string) => {
  const value = env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
};
