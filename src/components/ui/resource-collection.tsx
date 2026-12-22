import * as React from "react";
import {
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { ChevronLeft, ChevronRight, LayoutGrid, List, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export interface ResourceCollectionProps<TData> {
  data: TData[];
  totalCount: number;
  columns: ColumnDef<TData, any>[];
  renderCard: (item: TData) => React.ReactNode;
  viewMode: "card" | "list";
  onViewModeChange: (mode: "card" | "list") => void;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  searchPlaceholder?: string;
  filterControls?: React.ReactNode;
  categoryPills?: React.ReactNode;
  hasActiveFilters?: boolean;
  onResetFilters?: () => void;
  itemLabel?: string;
  emptyState?: React.ReactNode;
  emptyFilterState?: React.ReactNode;
  getRowClassName?: (item: TData) => string;
  disabledOverlay?: boolean;
  initialPageSize?: number;
  pageSizeOptions?: number[];
  className?: string;
}

export function ResourceCollection<TData>({
  data,
  totalCount,
  columns,
  renderCard,
  viewMode,
  onViewModeChange,
  searchQuery,
  onSearchQueryChange,
  searchPlaceholder = "Cari item...",
  filterControls,
  categoryPills,
  hasActiveFilters = false,
  onResetFilters,
  itemLabel = "item",
  emptyState,
  emptyFilterState,
  getRowClassName,
  disabledOverlay = false,
  initialPageSize = 25,
  pageSizeOptions = [10, 25, 50, 100],
  className,
}: ResourceCollectionProps<TData>) {
  const [pagination, setPagination] = React.useState({
    pageIndex: 0,
    pageSize: initialPageSize,
  });

  const table = useReactTable({
    data,
    columns,
    state: { pagination },
    onPaginationChange: setPagination,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
  });

  const pageCount = Math.max(1, table.getPageCount());
  const currentPageIndex = table.getState().pagination.pageIndex;
  const currentPageSize = table.getState().pagination.pageSize;

  React.useEffect(() => {
    if (currentPageIndex >= pageCount) {
      table.setPageIndex(0);
    }
  }, [data.length, pageCount, currentPageIndex, table]);

  const rows = table.getRowModel().rows;
  const startIndex = data.length === 0 ? 0 : currentPageIndex * currentPageSize + 1;
  const endIndex = Math.min((currentPageIndex + 1) * currentPageSize, data.length);

  if (totalCount === 0 && emptyState) {
    return <>{emptyState}</>;
  }

  const maxPageButtons = 5;
  let startPage = Math.max(0, currentPageIndex - Math.floor(maxPageButtons / 2));
  let endPage = Math.min(pageCount - 1, startPage + maxPageButtons - 1);
  if (endPage - startPage + 1 < maxPageButtons) {
    startPage = Math.max(0, endPage - maxPageButtons + 1);
  }
  const pageIndices: number[] = [];
  for (let i = startPage; i <= endPage; i++) {
    pageIndices.push(i);
  }

  return (
    <div className={cn("space-y-3", className)}>
      {/* Unified Toolbar */}
      <div className="rounded-xl border border-border bg-muted/50 p-3 space-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            <Input
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder={searchPlaceholder}
              className="pl-8 pr-7"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => onSearchQueryChange("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-muted-foreground hover:text-foreground transition-colors"
                title="Hapus pencarian"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {filterControls}

          <div className="inline-flex items-center rounded-lg border border-input bg-card p-0.5">
            <button
              type="button"
              onClick={() => onViewModeChange("card")}
              className={cn(
                "p-1 rounded transition-colors",
                viewMode === "card"
                  ? "bg-indigo-100 text-indigo-700 dark:bg-indigo-600/30 dark:text-indigo-300"
                  : "text-muted-foreground hover:text-foreground"
              )}
              title="Tampilan Kartu (Grid)"
            >
              <LayoutGrid className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onViewModeChange("list")}
              className={cn(
                "p-1 rounded transition-colors",
                viewMode === "list"
                  ? "bg-indigo-100 text-indigo-700 dark:bg-indigo-600/30 dark:text-indigo-300"
                  : "text-muted-foreground hover:text-foreground"
              )}
              title="Tampilan Daftar Ringkas (Tabel)"
            >
              <List className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {(categoryPills || onResetFilters || totalCount > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">{categoryPills}</div>
            <div className="flex items-center gap-2 text-[10px] font-mono text-muted-foreground">
              <span>
                Menampilkan {startIndex}–{endIndex} dari {data.length} {itemLabel}
                {data.length !== totalCount && ` (total ${totalCount})`}
              </span>
              {hasActiveFilters && onResetFilters && (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={onResetFilters}
                  className="text-amber-700 border-amber-300 bg-amber-50 hover:bg-amber-100 dark:text-amber-300 dark:border-amber-500/40 dark:bg-amber-500/10 dark:hover:bg-amber-500/20"
                >
                  Reset Filter
                </Button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Empty Filter State */}
      {data.length === 0 ? (
        emptyFilterState ?? (
          <div className="p-8 text-center border border-dashed border-border rounded-xl space-y-2.5 text-muted-foreground">
            <Search className="w-7 h-7 mx-auto opacity-50" />
            <p className="text-xs font-medium">
              Tidak ada {itemLabel} yang cocok dengan filter aktif.
            </p>
            {onResetFilters && (
              <Button variant="indigo" size="sm" onClick={onResetFilters}>
                Reset Filter
              </Button>
            )}
          </div>
        )
      ) : (
        <>
          <div
            className={cn(
              "transition-opacity duration-200",
              disabledOverlay && "opacity-45 pointer-events-none select-none grayscale-[35%]"
            )}
          >
            {viewMode === "list" ? (
              <div className="rounded-xl border border-border overflow-hidden">
                <Table>
                  <TableHeader>
                    {table.getHeaderGroups().map((headerGroup) => (
                      <TableRow key={headerGroup.id} className="hover:bg-transparent">
                        {headerGroup.headers.map((header) => (
                          <TableHead
                            key={header.id}
                            className={cn(
                              (header.column.columnDef.meta as { className?: string } | undefined)
                                ?.className
                            )}
                          >
                            {header.isPlaceholder
                              ? null
                              : flexRender(header.column.columnDef.header, header.getContext())}
                          </TableHead>
                        ))}
                      </TableRow>
                    ))}
                  </TableHeader>
                  <TableBody>
                    {rows.map((row) => (
                      <TableRow
                        key={row.id}
                        className={cn(getRowClassName?.(row.original))}
                      >
                        {row.getVisibleCells().map((cell) => (
                          <TableCell
                            key={cell.id}
                            className={cn(
                              (cell.column.columnDef.meta as { cellClassName?: string } | undefined)
                                ?.cellClassName
                            )}
                          >
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {rows.map((row) => (
                  <React.Fragment key={row.id}>{renderCard(row.original)}</React.Fragment>
                ))}
              </div>
            )}
          </div>

          {/* Standard Pagination Footer */}
          <div className="pt-3 border-t border-border flex flex-wrap items-center justify-between gap-3 text-xs font-mono text-muted-foreground">
            <div className="flex flex-wrap items-center gap-3">
              <select
                value={currentPageSize}
                onChange={(e) => {
                  table.setPageSize(Number(e.target.value));
                  table.setPageIndex(0);
                }}
                className="px-2.5 py-1 rounded-full text-xs font-semibold border border-input bg-card text-foreground focus:outline-none focus:ring-1 focus:ring-ring transition-colors cursor-pointer"
                title="Jumlah baris yang ditampilkan per halaman"
              >
                {pageSizeOptions.map((size) => (
                  <option key={size} value={size}>
                    {size} Baris / halaman
                  </option>
                ))}
              </select>
              <span className="text-[11px]">
                Halaman{" "}
                <span className="font-semibold text-foreground">{currentPageIndex + 1}</span> dari{" "}
                <span className="font-semibold text-foreground">{pageCount}</span>
              </span>
            </div>

            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="sm"
                onClick={() => table.setPageIndex(0)}
                disabled={!table.getCanPreviousPage()}
                title="Halaman pertama"
              >
                &laquo;
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => table.previousPage()}
                disabled={!table.getCanPreviousPage()}
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                <span>Prev</span>
              </Button>
              {pageIndices.map((idx) => (
                <Button
                  key={idx}
                  variant={idx === currentPageIndex ? "default" : "outline"}
                  size="sm"
                  onClick={() => table.setPageIndex(idx)}
                  className={cn(
                    "min-w-[28px] px-2",
                    idx === currentPageIndex &&
                      "bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-500"
                  )}
                >
                  {idx + 1}
                </Button>
              ))}
              <Button
                variant="outline"
                size="sm"
                onClick={() => table.nextPage()}
                disabled={!table.getCanNextPage()}
              >
                <span>Next</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => table.setPageIndex(pageCount - 1)}
                disabled={!table.getCanNextPage()}
                title="Halaman terakhir"
              >
                &raquo;
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
