const test = require('node:test');
const assert = require('node:assert/strict');
const { validateCarReviewContent } = require('../dist/utils/carReviewValidation');

test('review validation accepts ratings from one to five and trims the submitted text', () => {
  assert.deepEqual(
    validateCarReviewContent(5, '  Great trip and clean car.  '),
    { value: { rating: 5, comment: 'Great trip and clean car.' } }
  );
});

test('review validation rejects invalid ratings and comments outside the allowed length', () => {
  assert.match(validateCarReviewContent(0, 'Long enough review text').error, /1 to 5/);
  assert.match(validateCarReviewContent(6, 'Long enough review text').error, /1 to 5/);
  assert.match(validateCarReviewContent(4.5, 'Long enough review text').error, /1 to 5/);
  assert.match(validateCarReviewContent(4, ' too short ').error, /10 and 2,000/);
  assert.match(validateCarReviewContent(4, 'x'.repeat(2001)).error, /10 and 2,000/);
});
