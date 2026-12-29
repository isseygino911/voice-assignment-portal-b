import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { HttpError } from '../lib/http.js';

const LINK_TTL_SECONDS = 5 * 60;

let client;
// Region and keys come from the AWS_* variables. The checksum option keeps the SDK from signing a checksum of an empty
// body into upload links.
const s3 = () => (client ??= new S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED' }));

const bucket = () => {
  if (!process.env.S3_BUCKET) throw new HttpError(503, 'File storage is not set up yet');
  return process.env.S3_BUCKET;
};

// The browser sends the file straight to S3 with this link. S3 refuses any other type or size.
const uploadUrl = ({ key, contentType, size }) =>
  getSignedUrl(s3(), new PutObjectCommand({ Bucket: bucket(), Key: key, ContentType: contentType, ContentLength: size }), {
    expiresIn: LINK_TTL_SECONDS,
    signableHeaders: new Set(['content-type', 'content-length']),
  });

const downloadUrl = ({ key, name }) =>
  getSignedUrl(
    s3(),
    new GetObjectCommand({
      Bucket: bucket(),
      Key: key,
      ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    }),
    { expiresIn: LINK_TTL_SECONDS },
  );

// The size of a stored file, or null when it is not there.
const storedSize = async (key) => {
  try {
    return (await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }))).ContentLength;
  } catch (err) {
    if (err.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
};

const read = async (key) => {
  const { Body } = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
  return Buffer.from(await Body.transformToByteArray());
};

export { read, uploadUrl, downloadUrl, storedSize };
