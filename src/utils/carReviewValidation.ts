export type CarReviewContent = {
  rating: number;
  comment: string;
};

export type CarReviewContentValidation =
  | { value: CarReviewContent }
  | { error: string };

export const validateCarReviewContent = (
  rating: unknown,
  comment: unknown
): CarReviewContentValidation => {
  if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    return { error: 'Choose a rating from 1 to 5 stars.' };
  }
  if (typeof comment !== 'string' || comment.trim().length < 10 || comment.trim().length > 2000) {
    return { error: 'Review text must be between 10 and 2,000 characters.' };
  }
  return { value: { rating, comment: comment.trim() } };
};
