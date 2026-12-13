'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { BffError, bffQuery } from './bff';
import { decisionFromForm } from './review';

export interface UploadRequest {
  type: 'MOVIE' | 'SERIES';
  name: string;
  description: string;
  releaseYear?: number;
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

export interface UploadTicket {
  titleId: string;
  uploadUrl: string;
  method: string;
  headers: { name: string; value: string }[];
}

export type ActionResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Step 1 of an upload: the BFF creates the draft title and returns a pre-signed S3 URL.
 * Step 2 (in the browser) PUTs the file there; S3 then starts content approval by itself.
 */
export async function startUploadAction(input: UploadRequest): Promise<ActionResult<UploadTicket>> {
  try {
    const data = await bffQuery<{ startUpload: UploadTicket }>(
      `mutation Start($input: StartUploadInput!) {
        startUpload(input: $input) { titleId uploadUrl method headers { name value } }
      }`,
      { input },
    );
    return { ok: true, value: data.startUpload };
  } catch (error) {
    return { ok: false, error: error instanceof BffError ? error.message : 'Upload failed' };
  }
}

/** Approve, request changes or reject; then back to the queue. */
export async function decideReviewAction(form: FormData): Promise<void> {
  const input = decisionFromForm(form);
  try {
    await bffQuery(
      `mutation Decide($input: DecideReviewInput!) {
        decideReview(input: $input) { taskKey decision }
      }`,
      { input },
    );
  } catch (error) {
    const message = error instanceof BffError ? error.message : 'Could not save the decision';
    redirect(`/reviews/${encodeURIComponent(input.taskKey)}?error=${encodeURIComponent(message)}`);
  }
  revalidatePath('/reviews');
  redirect(`/reviews?decided=${input.decision}`);
}
