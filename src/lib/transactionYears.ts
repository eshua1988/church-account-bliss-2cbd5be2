type DatedTransaction = { date: Date | string };

export const getTransactionYears = (transactions: DatedTransaction[]): number[] =>
  [...new Set(transactions.map(transaction => new Date(transaction.date).getFullYear()).filter(Number.isFinite))]
    .sort((a, b) => b - a);

export const filterTransactionsByYear = <T extends DatedTransaction>(transactions: T[], years: ReadonlySet<number>): T[] =>
  transactions.filter(transaction => years.has(new Date(transaction.date).getFullYear()));
