declare module 'picomatch' {
  export interface PicomatchOptions { dot?: boolean; strictBrackets?: boolean }
  export default function picomatch(pattern: string, options?: PicomatchOptions): (input: string) => boolean;
}
