// templates/*.yaml are bundled as text (wrangler.toml [[rules]]).
declare module '*.yaml' {
  const text: string;
  export default text;
}
