import next from "eslint-config-next";

const config = [
  { ignores: [".next/**", "out/**", "playwright-report/**", "test-results/**", "src/components/liquid-glass/**"] },
  ...next,
];

export default config;

