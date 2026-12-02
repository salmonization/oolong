declare module 'qrcode' {
  interface QRCodeToStringOptions {
    type?: 'utf8' | 'svg' | 'terminal';
    margin?: number;
    width?: number;
  }

  const QRCode: {
    toString(text: string, options?: QRCodeToStringOptions): Promise<string>;
  };

  export default QRCode;
}
