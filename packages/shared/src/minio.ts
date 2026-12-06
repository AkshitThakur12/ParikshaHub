import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { config } from './config';

let s3Client: S3Client | null = null;

export function getS3(): S3Client {
  if (!s3Client) {
    s3Client = new S3Client({
      endpoint: config.minio.endpoint,
      region: config.minio.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.minio.accessKey,
        secretAccessKey: config.minio.secretKey,
      },
    });
  }
  return s3Client;
}

export async function ensureBucket(bucket = config.minio.bucket): Promise<void> {
  const client = getS3();
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  }
}

export async function putObject(
  key: string,
  body: Buffer | string,
  contentType = 'application/octet-stream',
  bucket = config.minio.bucket
): Promise<void> {
  await ensureBucket(bucket);
  await getS3().send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: typeof body === 'string' ? Buffer.from(body, 'utf8') : body,
      ContentType: contentType,
    })
  );
}

export async function getObjectBuffer(
  key: string,
  bucket = config.minio.bucket
): Promise<Buffer> {
  const res = await getS3().send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
    })
  );
  if (!res.Body) {
    throw new Error(`Empty MinIO object body for key ${key}`);
  }
  const bytes = await res.Body.transformToByteArray();
  return Buffer.from(bytes);
}

export async function objectExists(
  key: string,
  bucket = config.minio.bucket
): Promise<boolean> {
  try {
    await getS3().send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: key,
      })
    );
    return true;
  } catch {
    return false;
  }
}

