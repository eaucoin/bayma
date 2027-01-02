#include "rollback.h"

#include "clang/AST/ASTConsumer.h"
#include "clang/AST/DeclCXX.h"
#include "clang/AST/DeclContextInternals.h"
#include "clang/AST/DeclGroup.h"
#include "clang/Basic/SourceManager.h"
#include "clang/Lex/HeaderSearch.h"
#include "clang/Lex/MacroInfo.h"
#include "clang/Lex/PPCallbacks.h"
#include "clang/Lex/Preprocessor.h"
#include "clang/Sema/Sema.h"
#include "llvm/ADT/STLFunctionalExtras.h"
#include "llvm/Support/MemoryBuffer.h"

namespace bayma {

namespace {

using Changes = CellRollback::Changes;

using StaleHeaders = llvm::DenseSet<const clang::FileEntry *>;

class Recorder : public clang::PPCallbacks {
public:
  Recorder(clang::Preprocessor &PP, std::shared_ptr<Changes> Recorded,
           std::shared_ptr<StaleHeaders> Stale)
      : PP(PP), Recorded(std::move(Recorded)), Stale(std::move(Stale)) {}

  void InclusionDirective(clang::SourceLocation, const clang::Token &,
                          llvm::StringRef, bool, clang::CharSourceRange,
                          clang::OptionalFileEntryRef Header, llvm::StringRef,
                          llvm::StringRef, const clang::Module *, bool,
                          clang::SrcMgr::CharacteristicKind) override {
    // A header a failed cell reverted is read again, as it is now.
    if (!Header || !Stale->erase(&Header->getFileEntry()))
      return;
    if (auto Contents = llvm::MemoryBuffer::getFile(Header->getName(),
                                                    /*IsText=*/true))
      PP.getSourceManager().overrideFileContents(*Header, std::move(*Contents));
  }

  void MacroDefined(const clang::Token &Name,
                    const clang::MacroDirective *Directive) override {
    const clang::MacroDirective *Previous = Directive->getPrevious();
    changed(Name, Previous
                      ? const_cast<clang::MacroInfo *>(Previous->getMacroInfo())
                      : nullptr);
  }

  void MacroUndefined(const clang::Token &Name,
                      const clang::MacroDefinition &Definition,
                      const clang::MacroDirective *) override {
    changed(Name, Definition.getMacroInfo());
  }

  void FileChanged(clang::SourceLocation Location, FileChangeReason Reason,
                   clang::SrcMgr::CharacteristicKind,
                   clang::FileID Previous) override {
    clang::SourceManager &Sources = PP.getSourceManager();
    if (Reason == ExitFile) {
      if (!Recorded->Open.empty() && Recorded->Open.back() == Previous)
        Recorded->Open.pop_back();
      return;
    }
    if (Reason != EnterFile)
      return;
    clang::FileID Entered = Sources.getFileID(Location);
    Recorded->Open.push_back(Entered);
    // The cell's own input is the first file it enters.
    if (Recorded->Cell.isInvalid()) {
      Recorded->Cell = Entered;
      return;
    }
    // A header that becomes `#pragma once` in this cell is one to revert.
    auto Header = Sources.getFileEntryRefForID(Entered);
    if (Header && !PP.getHeaderSearchInfo().getFileInfo(*Header).isPragmaOnce)
      Recorded->Entered.emplace_back(Entered, *Header);
  }

private:
  void changed(const clang::Token &Name, clang::MacroInfo *Before) {
    Recorded->Macros.push_back(
        {Name.getIdentifierInfo(), Before,
         PP.getSourceManager().getFileID(Name.getLocation())});
  }

  clang::Preprocessor &PP;
  std::shared_ptr<Changes> Recorded;
  std::shared_ptr<StaleHeaders> Stale;
};

/// The latest declaration of `D`'s entity from before `Failed`, if any.
clang::NamedDecl *declaredBefore(const clang::NamedDecl &D,
                                 const clang::TranslationUnitDecl &Failed) {
  for (const clang::Decl *Earlier = D.getPreviousDecl(); Earlier;
       Earlier = Earlier->getPreviousDecl())
    if (Earlier->getTranslationUnitDecl() != &Failed)
      return const_cast<clang::NamedDecl *>(
          llvm::cast<clang::NamedDecl>(Earlier));
  return nullptr;
}

/// The link a declaration holds to its entity's others, which Clang keeps to
/// its own classes.
template <class T> struct Links : clang::Redeclarable<T> {
  static auto &of(T &D) {
    return static_cast<clang::Redeclarable<T> &>(D).*&Links::RedeclLink;
  }
};

/// The definition a C++ class's declarations share, which Clang keeps to them.
/// An explicit instantiation may name what its class keeps private.
auto definitionOfClass();
template <auto Member> struct SharedDefinition {
  friend auto definitionOfClass() { return Member; }
};
template struct SharedDefinition<&clang::CXXRecordDecl::DefinitionData>;

/// Takes `D` out of the chain of its entity's declarations. Clang resolves a
/// name to its entity's latest declaration, so a failed cell's would be what
/// later cells' uses refer to; and Clang says nothing of a use of one it found
/// invalid, as it said so where it was declared: the cell that called a
/// function would run without the call.
template <class T> void unlink(T &D) {
  T *First = D.getFirstDecl();
  // An entity the failed cell declared first has no earlier one to return to.
  if (First == &D)
    return;
  T *Before = D.getPreviousDecl();
  T *After = First->getMostRecentDecl();
  if (After == &D) {
    Links<T>::of(*First).setLatest(Before);
    return;
  }
  while (After->getPreviousDecl() != &D)
    After = After->getPreviousDecl();
  Links<T>::of(*After).setPrevious(Before);
}

/// As above, for whatever kind of declaration `D` is.
void unlinkDeclaration(clang::Decl &D) {
  if (auto *Template = llvm::dyn_cast<clang::RedeclarableTemplateDecl>(&D)) {
    unlink(*Template);
    if (clang::NamedDecl *Templated = Template->getTemplatedDecl())
      unlinkDeclaration(*Templated);
  } else if (auto *Function = llvm::dyn_cast<clang::FunctionDecl>(&D)) {
    unlink(*Function);
  } else if (auto *Variable = llvm::dyn_cast<clang::VarDecl>(&D)) {
    unlink(*Variable);
  } else if (auto *Tag = llvm::dyn_cast<clang::TagDecl>(&D)) {
    // A class defined by the failed cell is declared alone, as before it.
    if (auto *Class = llvm::dyn_cast<clang::CXXRecordDecl>(Tag);
        Class && Class->isThisDeclarationADefinition())
      for (clang::CXXRecordDecl *Earlier = Class->getPreviousDecl(); Earlier;
           Earlier = Earlier->getPreviousDecl())
        if (Earlier->getDefinition() == Class)
          Earlier->*definitionOfClass() = nullptr;
    unlink(*Tag);
  } else if (auto *Type = llvm::dyn_cast<clang::TypedefNameDecl>(&D)) {
    unlink(*Type);
  }
}

/// Reverts the names `Declared`, a context of `Failed`'s, declared in the
/// files reverted, and in the namespaces it reopened; and finds again those
/// the files kept declared at the top level, which Clang forgot.
void revertDeclarations(clang::DeclContext &Declared,
                        const clang::TranslationUnitDecl &Failed,
                        llvm::function_ref<bool(clang::FileID)> Reverted,
                        const clang::SourceManager &Sources) {
  for (clang::Decl *D : Declared.decls()) {
    auto *Named = llvm::dyn_cast<clang::NamedDecl>(D);
    clang::SourceLocation Location = D->getLocation();
    if (Named && !Named->getDeclName().isEmpty() && Location.isValid())
      if (clang::StoredDeclsMap *Names = Named->getDeclContext()
                                             ->getRedeclContext()
                                             ->getPrimaryContext()
                                             ->getLookupPtr()) {
        clang::DeclarationName Name = Named->getDeclName();
        clang::StoredDeclsList &Found = (*Names)[Name];
        bool Listed = llvm::is_contained(Found.getLookupResult(), Named);
        if (Reverted(Sources.getFileID(Sources.getExpansionLoc(Location)))) {
          if (Listed)
            Found.remove(Named);
          if (clang::NamedDecl *Earlier = declaredBefore(*Named, Failed))
            Found.addOrReplaceDecl(Earlier);
        } else if (!Listed &&
                   Named->getDeclContext()->getRedeclContext() ==
                       static_cast<const clang::DeclContext *>(&Failed)) {
          Found.addOrReplaceDecl(Named);
        }
        if (Found.isNull())
          Names->erase(Name);
      }
    if (Named && Location.isValid() &&
        Reverted(Sources.getFileID(Sources.getExpansionLoc(Location))))
      unlinkDeclaration(*Named);
    // An unscoped enumeration's enumerators are named in the context around
    // it, as what an `extern "C"` block declares is.
    auto *Enum = llvm::dyn_cast<clang::EnumDecl>(D);
    if (llvm::isa<clang::NamespaceDecl, clang::LinkageSpecDecl,
                  clang::ExportDecl>(D) ||
        (Enum && !Enum->isScoped()))
      revertDeclarations(*llvm::cast<clang::DeclContext>(D), Failed, Reverted,
                         Sources);
  }
}

/// C finds a name through Sema's chain of the declarations visible by it,
/// from which Clang takes a failed cell's top-level declarations, but not the
/// enumerators of its enumerations, its structures' among them: they are taken
/// here.
void forgetEnumerators(clang::Sema &S, const clang::DeclContext &Declared) {
  for (clang::Decl *D : Declared.decls()) {
    if (auto *Enum = llvm::dyn_cast<clang::EnumDecl>(D))
      for (clang::EnumConstantDecl *Enumerator : Enum->enumerators()) {
        clang::DeclarationName Name = Enumerator->getDeclName();
        if (llvm::is_contained(
                llvm::make_range(S.IdResolver.begin(Name), S.IdResolver.end()),
                Enumerator))
          S.IdResolver.RemoveDecl(Enumerator);
      }
    if (auto *Record = llvm::dyn_cast<clang::RecordDecl>(D))
      forgetEnumerators(S, *Record);
  }
}

} // namespace

CellRollback::CellRollback(clang::Sema &S, bool KeepParsedHeaders)
    : S(S), PP(S.getPreprocessor()), KeepParsedHeaders(KeepParsedHeaders),
      Recorded(std::make_shared<Changes>()),
      Stale(std::make_shared<StaleHeaders>()) {
  PP.addPPCallbacks(std::make_unique<Recorder>(PP, Recorded, Stale));
}

void CellRollback::begin() { *Recorded = Changes(); }

bool CellRollback::reverted(clang::FileID File) const {
  // The cell's own input, and the headers that failed to parse in it.
  return !KeepParsedHeaders || File == Recorded->Cell ||
         Recorded->Failed.contains(File);
}

void CellRollback::failed() {
  Recorded->Failed.insert(Recorded->Open.begin(), Recorded->Open.end());
  if (!Recorded->Unit)
    Recorded->Unit = S.getASTContext().getTranslationUnitDecl();
}

void CellRollback::instantiated(clang::FunctionDecl &Function) {
  Recorded->Functions.push_back(&Function);
}

void CellRollback::instantiated(clang::VarDecl &Variable) {
  Recorded->Variables.push_back(&Variable);
}

void CellRollback::revert(clang::TranslationUnitDecl *Unit) {
  if (!Unit)
    Unit = Recorded->Unit;
  clang::SourceManager &Sources = PP.getSourceManager();
  // Latest first, so a macro changed more than once returns to what it was
  // before the first change reverted.
  clang::SourceLocation Here =
      Sources.getLocForStartOfFile(Sources.getMainFileID());
  for (const Changes::Macro &Change : llvm::reverse(Recorded->Macros)) {
    if (!reverted(Change.Where))
      continue;
    if (Change.Before)
      PP.appendDefMacroDirective(Change.Name, Change.Before, Here);
    else
      PP.appendMacroDirective(Change.Name,
                              new (PP.getPreprocessorAllocator())
                                  clang::UndefMacroDirective(Here));
  }
  for (auto &[File, Header] : Recorded->Entered)
    if (reverted(File)) {
      PP.getHeaderSearchInfo().getFileInfo(Header).isPragmaOnce = false;
      Stale->insert(&Header.getFileEntry());
    }
  if (Unit) {
    revertDeclarations(
        *Unit, *Unit, [this](clang::FileID File) { return reverted(File); },
        Sources);
    if (!S.getLangOpts().CPlusPlus)
      forgetEnumerators(S, *Unit);
  }
  // What Sema made the code generator dropped, once the cell reported an
  // error; given to it now, it is generated for the cells that use it. Taken
  // first: what is given is recorded again, as any cell's is.
  Changes Made = std::exchange(*Recorded, Changes());
  clang::ASTConsumer &Consumer = S.getASTConsumer();
  for (clang::FunctionDecl *Function : Made.Functions)
    if (!Function->isInvalidDecl())
      Consumer.HandleTopLevelDecl(clang::DeclGroupRef(Function));
  for (clang::VarDecl *Variable : Made.Variables)
    if (!Variable->isInvalidDecl())
      Consumer.HandleCXXStaticMemberVarInstantiation(Variable);
  begin();
}

} // namespace bayma
