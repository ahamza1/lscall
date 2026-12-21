using DotnetLedger.Models;
using Microsoft.EntityFrameworkCore;

namespace DotnetLedger.Data;

public class LedgerDb : DbContext
{
    public LedgerDb(DbContextOptions<LedgerDb> options) : base(options) { }

    public DbSet<LedgerEntry> LedgerEntries { get; set; } = null!;
}
