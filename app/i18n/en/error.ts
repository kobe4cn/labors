// English dictionary, error pages under `error.*`（#154：403 / 404 / 500）.
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "error.403.title": "You don't have access to this page",
  "error.403.body": "If you believe this is a mistake, contact support.",
  "error.404.title": "Page not found",
  "error.404.body": "The page you are looking for does not exist or has been moved.",
  "error.500.title": "Something went wrong",
  "error.500.body": "An unexpected error occurred on our side. Please try again later.",
  "error.backHome": "Back to home",
} as const;
